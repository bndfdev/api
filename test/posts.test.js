process.env.NODE_ENV = 'test';
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const sharp = require('sharp');
const yaml = require('js-yaml');
const Ajv2020 = require('ajv/dist/2020');
const { SPEC_PATH } = require('../src/middleware/validate');
const { createApp } = require('../src/app');
const { config } = require('../src/config');
const { createLocalStorage } = require('../src/providers/storage/local');
const { createPostsService, sniffAudio, waveformFrom } = require('../src/modules/posts/service');
const { createPostsRouter, createPostAudioRouter, LIMITS } = require('../src/modules/posts/routes');
const Content = require('../models/Content');
const Post = require('../models/Post');
const db = require('./support/db');
const { assertProblem, makeUser, signIn } = require('./support/api');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bondfire-posts-'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bondfire-posts-tmp-'));
const storage = createLocalStorage({ dir, publicUrl: config.media.publicUrl });

// Small limits for the refusal tests; the other tests use them too (every file here is tiny).
const small = { ...config, media: { ...config.media, audioMaxBytes: 300 * 1024, audioMaxDurationMs: 60 * 1000 } };
const service = createPostsService({ storage, config: small });
const app = createApp({
  trustProxy: 1,
  storage,
  postsRouter: createPostsRouter({ service }),
  postAudioRouter: createPostAudioRouter({ service, config: small, tmpDir: tmp }),
});
// The real limits (200 MB, 30 minutes) with real routes, to show a file over the validator's 10 MB gets through.
const bigService = createPostsService({ storage });
const bigApp = createApp({
  trustProxy: 1,
  storage,
  postsRouter: createPostsRouter({ service: bigService }),
  postAudioRouter: createPostAudioRouter({ service: bigService, tmpDir: tmp }),
});

const spec = yaml.load(fs.readFileSync(SPEC_PATH, 'utf8'));
const ajv = new Ajv2020({ strict: false, logger: false });
const assertMatchesSpec = (name, value) => assert.equal(
  ajv.validate({ $ref: `#/components/schemas/${name}`, components: spec.components }, value),
  true,
  `${name}: ${JSON.stringify(ajv.errors)}`,
);

before(db.connect);
beforeEach(async () => {
  await db.clear();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
});
after(async () => {
  await db.disconnect();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function account() {
  return signIn(await makeUser({ password: '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA', emailVerified: true }));
}

async function guest() {
  const installationId = crypto.randomUUID();
  const headers = { 'X-Client-Platform': 'ios', 'X-Client-Version': '1.4.0', 'X-Installation-Id': installationId };
  const res = await request(app).post('/v1/auth/guest').set(headers)
    .send({ device: { installationId, platform: 'ios', appVersion: '1.4.0' }, dateOfBirth: '2000-01-01' });
  assert.equal(res.status, 201, res.text);
  return { headers: { ...headers, Authorization: `Bearer ${res.body.tokens.accessToken}` } };
}

// --- helpers ----------------------------------------------------------------------------------------------------

/** Bytes that start like an M4A, an ADTS AAC, an MP3 or a WAV file, then `size` bytes in all. */
function audioBytes(kind = 'mp4', size = 4096) {
  const head = {
    mp4: Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypM4A '), Buffer.alloc(12)]),
    aac: Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x00, 0x1f, 0xfc]),
    mp3: Buffer.from('ID3\u0004\u0000\u0000\u0000\u0000\u0000\u0000', 'latin1'),
    wav: Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE')]),
  }[kind];
  return Buffer.concat([head, crypto.randomBytes(Math.max(0, size - head.length))]);
}
const MIME = { mp4: 'audio/mp4', aac: 'audio/aac', mp3: 'audio/mpeg', wav: 'audio/wav' };

const createPost = (who, body = { type: 'song' }, extra = {}) => request(app).post('/v1/me/posts').set({ ...who.headers, ...extra }).send(body);
const getPost = (who, id) => request(app).get(`/v1/me/posts/${id}`).set(who.headers);
const patchPost = (who, id, body) => request(app).patch(`/v1/me/posts/${id}`).set(who.headers).send(body);
const deletePost = (who, id) => request(app).delete(`/v1/me/posts/${id}`).set(who.headers);
const publish = (who, id, extra = {}) => request(app).post(`/v1/me/posts/${id}/publish`).set({ ...who.headers, ...extra });

/** PUT audio. `fields` are the form fields; a field set to null is left out. */
function putAudio(who, id, {
  kind = 'mp4', bytes = audioBytes(kind), mime = MIME[kind], fields = {}, extra = {}, target = app, file = true,
} = {}) {
  const req = request(target).put(`/v1/me/posts/${id}/audio`).set({ ...who.headers, ...extra });
  if (file) req.attach('file', bytes, { filename: 'recording', contentType: mime });
  const all = { durationMs: '30000', ...fields };
  for (const [name, value] of Object.entries(all)) if (value !== null) req.field(name, String(value));
  return req;
}

const photo = (width, height, background = '#3366cc') => sharp({ create: { width, height, channels: 3, background } }).jpeg().toBuffer();
const FULL = JSON.stringify({ x: 0, y: 0, width: 1, height: 1 });
async function putImage(who, id, { file, crop = FULL } = {}) {
  const req = request(app).put(`/v1/me/posts/${id}/image`).set(who.headers);
  req.attach('file', file || await photo(600, 600), { filename: 'cover.jpg', contentType: 'image/jpeg' });
  if (crop !== null) req.field('crop', crop);
  return req;
}

/** A draft with audio and a title, ready to publish. */
async function readyPost(who, body = { type: 'song', title: 'Kites Over Tallow Bay' }, levels = [0.1, 0.9, 0.2, 0.4]) {
  const created = await createPost(who, body);
  assert.equal(created.status, 201, created.text);
  const uploaded = await putAudio(who, created.body.id, { fields: { levels: JSON.stringify(levels) } });
  assert.equal(uploaded.status, 200, uploaded.text);
  return created.body.id;
}

const filesUnder = (folder) => {
  const base = path.join(dir, ...folder.split('/'));
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base, { recursive: true });
};
const tmpLeft = () => fs.readdirSync(tmp);

async function album(who, title = 'Tallow Bay', songTitles = []) {
  const a = await Content.create({ ownerId: who.user._id, type: 'album', title, songCount: songTitles.length });
  const songs = [];
  for (const [i, songTitle] of songTitles.entries()) {
    songs.push(await Content.create({
      ownerId: who.user._id, type: 'song', title: songTitle, albumId: a._id, trackNumber: i + 1, durationSec: 100,
    }));
  }
  return { id: String(a._id), songs: songs.map((s) => String(s._id)) };
}

// ---------------------------------------------------------------------------
// Accounts only, and drafts

test('guests cannot post: every operation is 403 GUEST_NOT_ALLOWED', async () => {
  const who = await guest();
  const id = '6650f1c2a4b7e9d3c1f00d01';
  assertProblem(await createPost(who), 403, 'GUEST_NOT_ALLOWED');
  assertProblem(await getPost(who, id), 403, 'GUEST_NOT_ALLOWED');
  assertProblem(await patchPost(who, id, { title: 'x' }), 403, 'GUEST_NOT_ALLOWED');
  assertProblem(await deletePost(who, id), 403, 'GUEST_NOT_ALLOWED');
  assertProblem(await publish(who, id), 403, 'GUEST_NOT_ALLOWED');
  assertProblem(await putAudio(who, id), 403, 'GUEST_NOT_ALLOWED');
  assertProblem(await putImage(who, id), 403, 'GUEST_NOT_ALLOWED');
  assertProblem(await request(app).put(`/v1/me/albums/${id}/songs`).set(who.headers).send({ songIds: [] }), 403, 'GUEST_NOT_ALLOWED');
  const noToken = await request(app).put(`/v1/me/posts/${id}/audio`).field('durationMs', '1000');
  assertProblem(noToken, 401, 'UNAUTHENTICATED');
  assert.deepEqual(tmpLeft(), [], 'nothing was read for a refused request');
});

test('create, read, change and discard a draft', async () => {
  const who = await account();
  const created = await createPost(who, { type: 'story' });
  assert.equal(created.status, 201, created.text);
  assertMatchesSpec('Post', created.body);
  assert.deepEqual(
    { type: created.body.type, status: created.body.status, title: created.body.title, tags: created.body.tags, audio: created.body.audio, waveform: created.body.waveform, image: created.body.image, contentId: created.body.contentId, reduceNoise: created.body.reduceNoise },
    { type: 'story', status: 'draft', title: null, tags: [], audio: null, waveform: null, image: null, contentId: null, reduceNoise: false },
  );
  assert.equal(await Post.countDocuments({ ownerId: who.user._id }), 1);

  const read = await getPost(who, created.body.id);
  assert.equal(read.status, 200);
  assert.deepEqual(read.body, created.body);

  const patched = await patchPost(who, created.body.id, {
    title: '  My first story  ', genre: 'Folk', location: 'Lisbon', reduceNoise: true, tags: [' calm ', 'Calm', 'night', ''], backgroundTrackId: 'rain-01',
  });
  assert.equal(patched.status, 200, patched.text);
  assertMatchesSpec('Post', patched.body);
  assert.equal(patched.body.title, 'My first story');
  assert.deepEqual(patched.body.tags, ['calm', 'night'], 'trimmed, empty dropped, duplicates in any case kept once');
  assert.deepEqual([patched.body.genre, patched.body.location, patched.body.reduceNoise, patched.body.backgroundTrackId], ['Folk', 'Lisbon', true, 'rain-01']);

  const cleared = await request(app).patch(`/v1/me/posts/${created.body.id}`).set(who.headers)
    .set('Content-Type', 'application/merge-patch+json').send({ genre: null, location: '   ' });
  assert.equal(cleared.status, 200, cleared.text);
  assert.deepEqual([cleared.body.genre, cleared.body.location, cleared.body.title], [null, null, 'My first story']);

  assert.equal((await deletePost(who, created.body.id)).status, 204);
  assert.equal(await Post.countDocuments({}), 0);
  assertProblem(await getPost(who, created.body.id), 404, 'POST_NOT_FOUND');
  assertProblem(await deletePost(who, created.body.id), 404, 'POST_NOT_FOUND');
});

test('bad details are 422 with a field error each; a bad id or an unknown id is 404', async () => {
  const who = await account();
  assert.equal((await createPost(who, {})).status, 422);
  assert.equal((await createPost(who, { type: 'podcast' })).status, 422);
  assert.equal((await createPost(who, { type: 'song', surprise: 1 })).status, 422);
  const tooLong = await createPost(who, { type: 'song', title: 'x'.repeat(101) });
  assertProblem(tooLong, 422, 'VALIDATION_FAILED');
  assert.deepEqual(tooLong.body.errors.map((e) => e.field), ['/title']);
  const tooMany = await createPost(who, { type: 'song', tags: Array.from({ length: 11 }, (_, i) => `t${i}`) });
  assertProblem(tooMany, 422, 'VALIDATION_FAILED');
  assert.deepEqual(tooMany.body.errors.map((e) => e.field), ['/tags']);
  assert.equal(await Post.countDocuments({}), 0);
  const created = await createPost(who);
  assert.equal((await patchPost(who, created.body.id, {})).status, 422, 'an empty patch');
  assert.equal((await patchPost(who, created.body.id, { type: 'story' })).status, 422, 'the type cannot change');
  assert.equal((await patchPost(who, created.body.id, { title: 'bad\u0007title' })).status, 422);
  assertProblem(await getPost(who, 'nope'), 404, 'POST_NOT_FOUND');
  assertProblem(await getPost(who, '6650f1c2a4b7e9d3c1f0ffff'), 404, 'POST_NOT_FOUND');
});

test('another user\'s post is 404 for every operation, and nothing changes', async () => {
  const owner = await account();
  const other = await account();
  const id = await readyPost(owner);
  assertProblem(await getPost(other, id), 404, 'POST_NOT_FOUND');
  assertProblem(await patchPost(other, id, { title: 'mine now' }), 404, 'POST_NOT_FOUND');
  assertProblem(await deletePost(other, id), 404, 'POST_NOT_FOUND');
  assertProblem(await publish(other, id), 404, 'POST_NOT_FOUND');
  assertProblem(await putAudio(other, id), 404, 'POST_NOT_FOUND');
  assertProblem(await putImage(other, id), 404, 'POST_NOT_FOUND');
  assert.deepEqual(tmpLeft(), []);
  const mine = await getPost(owner, id);
  assert.equal(mine.body.title, 'Kites Over Tallow Bay');
  assert.equal(await Content.countDocuments({}), 0);
});

test('a draft is private: not in the Profile list and not a song to the player', async () => {
  const who = await account();
  const id = await readyPost(who);
  const list = await request(app).get('/v1/me/content').set(who.headers);
  assert.equal(list.status, 200);
  assert.equal(list.body.page.total, 0);
  assertProblem(await request(app).get(`/v1/songs/${id}`).set(who.headers), 404, 'CONTENT_NOT_FOUND');
});

test('Idempotency-Key on creating: a retry gets the same draft, not a second one', async () => {
  const who = await account();
  const key = crypto.randomUUID();
  const first = await createPost(who, { type: 'song' }, { 'Idempotency-Key': key });
  const again = await createPost(who, { type: 'song' }, { 'Idempotency-Key': key });
  assert.equal(first.status, 201);
  assert.equal(again.status, 201);
  assert.equal(again.headers['idempotent-replayed'], 'true');
  assert.equal(again.body.id, first.body.id);
  assert.equal(await Post.countDocuments({}), 1);
  assertProblem(await createPost(who, { type: 'story' }, { 'Idempotency-Key': key }), 422, 'IDEMPOTENCY_KEY_REUSED');
});

// ---------------------------------------------------------------------------
// Audio

test('PUT audio stores the file, makes the waveform from the levels and answers a ready Post', async () => {
  const who = await account();
  const created = await createPost(who);
  // 256 samples, each slice of two samples has one loud and one quiet one; slice 10 holds the peak.
  const levels = Array.from({ length: 256 }, (_, i) => (i % 2 === 0 ? 0.2 : 0.4));
  levels[21] = 0.95;
  const bytes = audioBytes('mp4', 5000);
  const res = await putAudio(who, created.body.id, { bytes, fields: { durationMs: 45000, levels: JSON.stringify(levels) } });
  assert.equal(res.status, 200, res.text);
  assertMatchesSpec('Post', res.body);
  assert.deepEqual(res.body.audio, { mimeType: 'audio/mp4', sizeBytes: 5000, durationMs: 45000, status: 'ready' });
  assert.equal(res.body.waveform.length, 128);
  assert.equal(res.body.waveform[10], 0.95, 'the loudest sample of the slice');
  assert.equal(res.body.waveform[0], 0.4);
  assert.equal(res.body.waveform[11], 0.4);
  assert.ok(res.body.waveform.every((v) => v >= 0 && v <= 1));
  assert.equal(JSON.stringify(res.body).includes('audio/'), true);
  assert.equal(res.body.audio.key, undefined, 'the storage key is never shown');

  const stored = await Post.findById(created.body.id).lean();
  assert.match(stored.audio.key, /^audio\/[0-9a-f]{24}\/[0-9a-f]{24}\/[0-9a-f]{24}\/audio\.m4a$/);
  assert.deepEqual(fs.readFileSync(path.join(dir, ...stored.audio.key.split('/'))), bytes);
  assert.deepEqual(tmpLeft(), [], 'the temporary file is gone');
});

test('without levels the waveform is flat; each audio type is accepted and kept', async () => {
  const who = await account();
  for (const kind of ['mp4', 'aac', 'mp3', 'wav']) {
    const { body: post } = await createPost(who);
    const res = await putAudio(who, post.id, { kind });
    assert.equal(res.status, 200, `${kind}: ${res.text}`);
    assert.equal(res.body.audio.mimeType, MIME[kind]);
    assert.deepEqual(res.body.waveform, new Array(128).fill(0.5));
  }
  const { body: post } = await createPost(who);
  for (const mime of ['audio/x-m4a', 'audio/m4a']) {
    const res = await putAudio(who, post.id, { kind: 'mp4', mime });
    assert.equal(res.status, 200, `${mime}: ${res.text}`);
    assert.equal(res.body.audio.mimeType, mime);
  }
});

test('audio refusals: type, bytes that are not that type, size, length, missing parts, levels', async () => {
  const who = await account();
  const { body: post } = await createPost(who);
  const id = post.id;

  assertProblem(await putAudio(who, id, { bytes: Buffer.from('plain text, not audio'), mime: 'text/plain' }), 415, 'UNSUPPORTED_MEDIA_TYPE');
  assertProblem(await putAudio(who, id, { bytes: audioBytes('mp4'), mime: 'application/octet-stream' }), 415, 'UNSUPPORTED_MEDIA_TYPE');
  // The header says MP3 or M4A; the bytes are something else (a WAV, a text file).
  assertProblem(await putAudio(who, id, { bytes: audioBytes('wav'), mime: 'audio/mpeg' }), 415, 'UNSUPPORTED_MEDIA_TYPE');
  assertProblem(await putAudio(who, id, { bytes: Buffer.from('this is not an m4a file at all'), mime: 'audio/mp4' }), 415, 'UNSUPPORTED_MEDIA_TYPE');
  assertProblem(await putAudio(who, id, { bytes: audioBytes('mp4'), mime: 'audio/wav' }), 415, 'UNSUPPORTED_MEDIA_TYPE');

  const tooBig = await putAudio(who, id, { bytes: audioBytes('mp4', 301 * 1024) });
  assertProblem(tooBig, 413, 'PAYLOAD_TOO_LARGE');
  assert.equal(tooBig.body.meta.maxBytes, 300 * 1024);
  const justRight = await putAudio(who, id, { bytes: audioBytes('mp4', 300 * 1024) });
  assert.equal(justRight.status, 200, justRight.text);

  for (const durationMs of ['0', '-5', 'abc', '1.5', '']) {
    const res = await putAudio(who, id, { fields: { durationMs } });
    assertProblem(res, 422, 'VALIDATION_FAILED');
    assert.equal(res.body.errors[0].field, '/durationMs', durationMs);
  }
  assertProblem(await putAudio(who, id, { fields: { durationMs: null } }), 422, 'VALIDATION_FAILED');
  const tooLong = await putAudio(who, id, { fields: { durationMs: 60001 } });
  assertProblem(tooLong, 422, 'AUDIO_TOO_LONG');
  assert.equal(tooLong.body.meta.maxDurationMs, 60000);
  assert.equal((await putAudio(who, id, { fields: { durationMs: 60000 } })).status, 200, 'exactly the limit is fine');

  assertProblem(await putAudio(who, id, { file: false }), 422, 'VALIDATION_FAILED');
  for (const levels of ['not json', '{"a":1}', '[0.5, 2]', '[0.5, -0.1]', '["x"]']) {
    const res = await putAudio(who, id, { fields: { levels } });
    assertProblem(res, 422, 'VALIDATION_FAILED');
    assert.equal(res.body.errors[0].field, '/levels', levels);
  }
  const json = await request(app).put(`/v1/me/posts/${id}/audio`).set(who.headers).send({ durationMs: 1000 });
  assertProblem(json, 415, 'UNSUPPORTED_MEDIA_TYPE');
  assertProblem(await request(app).get(`/v1/me/posts/${id}/audio`).set(who.headers), 405, 'METHOD_NOT_ALLOWED');
  assert.deepEqual(tmpLeft(), [], 'no refusal leaves a temporary file behind');
});

test('a file larger than the validator\'s 10 MB is accepted up to the audio limit (streamed, not held in memory)', async () => {
  const who = await account();
  const { body: post } = await createPost(who);
  const bytes = audioBytes('wav', 12 * 1024 * 1024);
  const res = await putAudio(who, post.id, { kind: 'wav', bytes, target: bigApp, fields: { durationMs: 600000 } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.audio.sizeBytes, bytes.length);
  const stored = await Post.findById(post.id).lean();
  assert.equal(fs.statSync(path.join(dir, ...stored.audio.key.split('/'))).size, bytes.length);
  assert.deepEqual(tmpLeft(), []);
  // The real limit is in /config.
  const cfg = await request(app).get('/v1/config').set(who.headers);
  assert.equal(cfg.body.limits.audioMaxBytes, 200 * 1024 * 1024);
});

test('uploading again replaces the audio and deletes the old file; discarding deletes the files', async () => {
  const who = await account();
  const id = await readyPost(who);
  const first = await Post.findById(id).lean();
  const firstFile = path.join(dir, ...first.audio.key.split('/'));
  assert.ok(fs.existsSync(firstFile));
  const second = await putAudio(who, id, { kind: 'wav', fields: { durationMs: 10000 } });
  assert.equal(second.status, 200);
  assert.equal(fs.existsSync(firstFile), false, 'the old audio is deleted');
  assert.equal(filesUnder(`audio/${who.user._id}/${id}`).filter((f) => f.endsWith('.wav')).length, 1);
  assert.equal((await putImage(who, id)).status, 200);
  assert.ok(filesUnder(`covers/${who.user._id}`).length > 0);
  assert.equal((await deletePost(who, id)).status, 204);
  assert.deepEqual(filesUnder(`audio/${who.user._id}/${id}`), []);
  assert.deepEqual(filesUnder(`covers/${who.user._id}`), []);
});

test('Idempotency-Key on the audio: a retry replays the answer, a different file under the same key is refused', async () => {
  const who = await account();
  const { body: post } = await createPost(who);
  const key = crypto.randomUUID();
  const bytes = audioBytes('mp4', 3000);
  const first = await putAudio(who, post.id, { bytes, extra: { 'Idempotency-Key': key } });
  const again = await putAudio(who, post.id, { bytes, extra: { 'Idempotency-Key': key } });
  assert.equal(first.status, 200);
  assert.equal(again.headers['idempotent-replayed'], 'true');
  assert.deepEqual(again.body, first.body);
  assertProblem(await putAudio(who, post.id, { bytes: audioBytes('mp4', 3000), extra: { 'Idempotency-Key': key } }), 422, 'IDEMPOTENCY_KEY_REUSED');
  assert.deepEqual(tmpLeft(), []);
});

// ---------------------------------------------------------------------------
// Cover

test('PUT image stores the cover with the profile photo rules and shows it on the post', async () => {
  const who = await account();
  const { body: post } = await createPost(who);
  const res = await putImage(who, post.id, { file: await photo(700, 700, '#aa3322') });
  assert.equal(res.status, 200, res.text);
  assertMatchesSpec('Post', res.body);
  assertMatchesSpec('Image', res.body.image);
  assert.equal(res.body.image.status, 'ready');
  assert.deepEqual([res.body.image.width, res.body.image.height], [512, 512]);
  assert.deepEqual(Object.keys(res.body.image.variants), ['128', '256', '512']);
  assert.ok(res.body.image.url.startsWith(`${config.media.publicUrl}/covers/${who.user._id}/`));
  assert.equal(res.body.image.palette.version, 1);
  assert.equal(typeof res.body.image.blurhash, 'string');
  const meta = await sharp(fs.readFileSync(path.join(dir, ...new URL(res.body.image.url).pathname.split('/').slice(2)))).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.exif, undefined);
  assert.equal(filesUnder(`covers/${who.user._id}`).filter((f) => f.endsWith('.jpg')).length, 3);

  const replaced = await putImage(who, post.id, { file: await photo(600, 600, '#22aa33') });
  assert.equal(replaced.status, 200);
  assert.notEqual(replaced.body.image.url, res.body.image.url);
  assert.equal(filesUnder(`covers/${who.user._id}`).filter((f) => f.endsWith('.jpg')).length, 3, 'the old cover is deleted');

  assertProblem(await putImage(who, post.id, { crop: JSON.stringify({ x: 0, y: 0, width: 1, height: 0.5 }) }), 422, 'CROP_INVALID');
  assertProblem(await putImage(who, post.id, { file: Buffer.from('not a picture') }), 422, 'IMAGE_UNREADABLE');
  assertProblem(await putImage(who, post.id, { file: await photo(100, 100) }), 422, 'IMAGE_TOO_SMALL');
});

// ---------------------------------------------------------------------------
// Publish

test('publish needs audio and a title', async () => {
  const who = await account();
  const { body: bare } = await createPost(who);
  const res = await publish(who, bare.id);
  assertProblem(res, 422, 'VALIDATION_FAILED');
  assert.deepEqual(res.body.errors.map((e) => [e.field, e.code]), [['/audio', 'AUDIO_UNAVAILABLE'], ['/title', 'VALIDATION_FAILED']]);

  await putAudio(who, bare.id);
  const noTitle = await publish(who, bare.id);
  assertProblem(noTitle, 422, 'VALIDATION_FAILED');
  assert.deepEqual(noTitle.body.errors.map((e) => e.field), ['/title']);
  await patchPost(who, bare.id, { title: '   ' });
  assert.equal((await publish(who, bare.id)).status, 422, 'a blank title is no title');

  const { body: titled } = await createPost(who, { type: 'song', title: 'Only a title' });
  assert.deepEqual((await publish(who, titled.id)).body.errors.map((e) => e.field), ['/audio']);
  assert.equal(await Content.countDocuments({}), 0);
  assert.equal((await getPost(who, bare.id)).body.status, 'draft');
});

test('publishing creates a song the player can play, and the Profile lists it', async () => {
  const who = await account();
  const created = await createPost(who, {
    type: 'song', title: '  Kites Over Tallow Bay ', genre: 'Folk', tags: ['coast', 'acoustic'], location: 'Porto', reduceNoise: true, backgroundTrackId: 'rain-01',
  });
  const id = created.body.id;
  const levels = Array.from({ length: 400 }, (_, i) => Math.abs(Math.sin(i / 7)));
  const audio = await putAudio(who, id, { target: bigApp, fields: { durationMs: 214380, levels: JSON.stringify(levels) } });
  assert.equal(audio.status, 200, audio.text);
  const cover = await putImage(who, id);
  assert.equal(cover.status, 200);

  const res = await publish(who, id);
  assert.equal(res.status, 200, res.text);
  assertMatchesSpec('Content', res.body);
  assert.equal(res.body.type, 'song');
  assert.equal(res.body.title, 'Kites Over Tallow Bay');
  assert.equal(res.body.durationSec, 214);
  assert.equal(res.body.hidden, false);
  assert.ok(res.body.image.url.includes('/covers/'));

  const post = (await getPost(who, id)).body;
  assert.equal(post.status, 'published');
  assert.equal(post.contentId, res.body.id);
  assert.ok(post.publishedAt);

  const row = await Content.findById(res.body.id).lean();
  assert.equal(String(row.ownerId), String(who.user._id));
  assert.deepEqual([row.genre, row.tags, row.location, row.reduceNoise, row.backgroundTrackId], ['Folk', ['coast', 'acoustic'], 'Porto', true, 'rain-01']);
  assert.ok(row.publishedAt instanceof Date);
  assert.equal(row.audio.status, 'ready');
  assert.equal(row.waveform.length, 128);
  assert.equal(row.image.palette.version, 1);
  assert.equal(row.songCount, null);

  // The existing player endpoints serve it, unchanged.
  const song = await request(app).get(`/v1/songs/${res.body.id}`).set(who.headers);
  assert.equal(song.status, 200, song.text);
  assertMatchesSpec('Song', song.body);
  assert.equal(song.body.title, 'Kites Over Tallow Bay');
  assert.equal(song.body.durationMs, 214380);
  assert.equal(song.body.playable, true);
  assert.equal(song.body.album, null);
  assert.equal(song.body.waveform.length, 128);
  assert.equal(song.body.image.width, 512);
  assert.equal(song.body.artist.id, String(who.user._id));
  const playback = await request(app).get(`/v1/songs/${res.body.id}/playback`).set(who.headers);
  assert.equal(playback.status, 200, playback.text);
  assertMatchesSpec('Playback', playback.body);
  assert.equal(playback.body.mimeType, 'audio/mp4');
  assert.equal(playback.body.durationMs, 214380);
  const served = await request(app).get(new URL(playback.body.url).pathname);
  assert.equal(served.status, 200, 'the stored file is served at /media');
  const ranged = await request(app).get(new URL(playback.body.url).pathname).set('Range', 'bytes=0-9');
  assert.equal(ranged.status, 206);

  const list = await request(app).get('/v1/me/content?type=song').set(who.headers);
  assert.deepEqual(list.body.data.map((c) => c.id), [res.body.id]);
  // Another listener can play it too.
  const fan = await account();
  assert.equal((await request(app).get(`/v1/songs/${res.body.id}/playback`).set(fan.headers)).status, 200);
});

test('a published post can no longer change; publishing twice answers with the same content', async () => {
  const who = await account();
  const id = await readyPost(who);
  const first = await publish(who, id);
  const second = await publish(who, id);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, first.body);
  assert.equal(await Content.countDocuments({}), 1);

  assertProblem(await patchPost(who, id, { title: 'new' }), 409, 'POST_NOT_DRAFT');
  assertProblem(await deletePost(who, id), 409, 'POST_NOT_DRAFT');
  assertProblem(await putAudio(who, id), 409, 'POST_NOT_DRAFT');
  assertProblem(await putImage(who, id), 409, 'POST_NOT_DRAFT');
  assert.deepEqual(tmpLeft(), []);
  assert.equal((await Content.findById(first.body.id)).title, 'Kites Over Tallow Bay');
  assert.ok(filesUnder(`audio/${who.user._id}/${id}`).length > 0, 'the published audio is kept');
});

test('publish with an Idempotency-Key replays; two publishes at once make one item', async () => {
  const who = await account();
  const id = await readyPost(who);
  const key = crypto.randomUUID();
  const a = await publish(who, id, { 'Idempotency-Key': key });
  const b = await publish(who, id, { 'Idempotency-Key': key });
  assert.equal(b.headers['idempotent-replayed'], 'true');
  assert.deepEqual(b.body, a.body);

  const other = await readyPost(who, { type: 'song', title: 'Race' });
  const results = await Promise.all([publish(who, other), publish(who, other), publish(who, other)]);
  for (const res of results) assert.ok([200, 409].includes(res.status), res.text);
  assert.ok(results.some((res) => res.status === 200));
  assert.equal(await Content.countDocuments({ title: 'Race' }), 1);
  const ids = new Set(results.filter((r) => r.status === 200).map((r) => r.body.id));
  assert.equal(ids.size, 1);
  const retry = await publish(who, other);
  assert.equal(retry.status, 200);
  assert.ok(ids.has(retry.body.id));
});

test('a publish that died is taken over after two minutes, not before', async () => {
  const who = await account();
  const id = await readyPost(who);
  await Post.updateOne({ _id: id }, { $set: { status: 'publishing', publishingAt: new Date() } });
  assertProblem(await publish(who, id), 409, 'POST_PUBLISHING');
  assert.equal((await getPost(who, id)).body.status, 'publishing');
  assertProblem(await patchPost(who, id, { title: 'x' }), 409, 'POST_NOT_DRAFT');
  await Post.updateOne({ _id: id }, { $set: { publishingAt: new Date(Date.now() - 5 * 60 * 1000) } });
  assert.equal((await publish(who, id)).status, 200);
  assert.equal(await Content.countDocuments({}), 1);
});

test('a story is published as a story item; the player\'s song endpoints do not serve it', async () => {
  const who = await account();
  const id = await readyPost(who, { type: 'story', title: 'A night in Lisbon' });
  const res = await publish(who, id);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.type, 'story');
  const list = await request(app).get('/v1/me/content?type=story').set(who.headers);
  assert.deepEqual(list.body.data.map((c) => c.id), [res.body.id]);
  // Recorded finding: GET /songs/{id} and /playback look only at items of type song.
  assertProblem(await request(app).get(`/v1/songs/${res.body.id}`).set(who.headers), 404, 'CONTENT_NOT_FOUND');
  assertProblem(await request(app).get(`/v1/songs/${res.body.id}/playback`).set(who.headers), 404, 'CONTENT_NOT_FOUND');
  // Only songs go on albums.
  const a = await album(who);
  const { body: draftStory } = await createPost(who, { type: 'story', title: 'Draft story' });
  const refused = await patchPost(who, draftStory.id, { albumId: a.id });
  assertProblem(refused, 422, 'VALIDATION_FAILED');
  assert.equal(refused.body.errors[0].field, '/albumId');
});

// ---------------------------------------------------------------------------
// Albums

test('a song on an album goes last and the album\'s count goes up', async () => {
  const who = await account();
  const a = await album(who, 'Tallow Bay', ['One', 'Two']);
  const id = await readyPost(who, { type: 'song', title: 'Three', albumId: a.id });
  const res = await publish(who, id);
  assert.equal(res.status, 200, res.text);
  const row = await Content.findById(res.body.id).lean();
  assert.equal(String(row.albumId), a.id);
  assert.equal(row.trackNumber, 3);
  assert.equal((await Content.findById(a.id).lean()).songCount, 3);

  const id4 = await readyPost(who, { type: 'song', title: 'Four', albumId: a.id });
  const four = await publish(who, id4);
  assert.equal((await Content.findById(four.body.id).lean()).trackNumber, 4);
  assert.equal((await Content.findById(a.id).lean()).songCount, 4);

  const shown = await request(app).get(`/v1/albums/${a.id}`).set(who.headers);
  assert.equal(shown.status, 200, shown.text);
  assert.deepEqual(shown.body.songs.map((s) => s.title), ['One', 'Two', 'Three', 'Four']);
  const song = await request(app).get(`/v1/songs/${res.body.id}`).set(who.headers);
  assert.equal(song.body.album.id, a.id);
});

test('an empty album gets track 1; albumId must be the user\'s own album', async () => {
  const who = await account();
  const other = await account();
  const mine = await album(who, 'Mine');
  const theirs = await album(other, 'Theirs', ['x']);
  const { body: post } = await createPost(who, { type: 'song', title: 'First', albumId: mine.id });
  assert.equal(post.albumId, mine.id);
  await putAudio(who, post.id);
  const res = await publish(who, post.id);
  assert.equal((await Content.findById(res.body.id).lean()).trackNumber, 1);

  const refused = await createPost(who, { type: 'song', albumId: theirs.id });
  assertProblem(refused, 422, 'VALIDATION_FAILED');
  assert.deepEqual([refused.body.errors[0].field, refused.body.errors[0].code], ['/albumId', 'ALBUM_NOT_FOUND']);
  const { body: draft } = await createPost(who, { type: 'song', title: 'x' });
  assertProblem(await patchPost(who, draft.id, { albumId: theirs.id }), 422, 'VALIDATION_FAILED');
  const song = await Content.create({ ownerId: who.user._id, type: 'song', title: 'not an album' });
  assertProblem(await patchPost(who, draft.id, { albumId: String(song._id) }), 422, 'VALIDATION_FAILED');
  const cleared = await patchPost(who, post.id, { albumId: null });
  assert.equal(cleared.status, 409, 'published: the album can no longer change');
  const cleared2 = await patchPost(who, draft.id, { albumId: mine.id });
  assert.equal(cleared2.body.albumId, mine.id);
  assert.equal((await patchPost(who, draft.id, { albumId: null })).body.albumId, null);
});

test('an album deleted before publishing refuses the publish and leaves the draft as it was', async () => {
  const who = await account();
  const a = await album(who, 'Gone');
  const id = await readyPost(who, { type: 'song', title: 'Orphan', albumId: a.id });
  await Content.deleteOne({ _id: a.id });
  const res = await publish(who, id);
  assertProblem(res, 422, 'VALIDATION_FAILED');
  assert.deepEqual([res.body.errors[0].field, res.body.errors[0].code], ['/albumId', 'ALBUM_NOT_FOUND']);
  assert.equal((await getPost(who, id)).body.status, 'draft');
  assert.equal(await Content.countDocuments({ title: 'Orphan' }), 0);
  assert.equal((await patchPost(who, id, { albumId: null })).status, 200);
  assert.equal((await publish(who, id)).status, 200);
});

const putOrder = (who, albumId, songIds) => request(app).put(`/v1/me/albums/${albumId}/songs`).set(who.headers).send({ songIds });

test('PUT /me/albums/{albumId}/songs sets the order from the exact list of songs', async () => {
  const who = await account();
  const a = await album(who, 'Tallow Bay', ['One', 'Two', 'Three']);
  const [one, two, three] = a.songs;
  const res = await putOrder(who, a.id, [three, one, two]);
  assert.equal(res.status, 200, res.text);
  assertMatchesSpec('AlbumSongs', res.body);
  assert.deepEqual(res.body, { albumId: a.id, songIds: [three, one, two] });
  const shown = await request(app).get(`/v1/albums/${a.id}`).set(who.headers);
  assert.deepEqual(shown.body.songs.map((s) => s.title), ['Three', 'One', 'Two']);
  assert.deepEqual((await Content.find({ albumId: a.id }).sort({ trackNumber: 1 }).lean()).map((s) => s.trackNumber), [1, 2, 3]);
  assert.equal((await putOrder(who, a.id, [three, one, two])).status, 200, 'sending the same order again is fine');

  // A new song publishes last after the reorder.
  const id = await readyPost(who, { type: 'song', title: 'Four', albumId: a.id });
  const four = await publish(who, id);
  const after = await request(app).get(`/v1/albums/${a.id}`).set(who.headers);
  assert.deepEqual(after.body.songs.map((s) => s.title), ['Three', 'One', 'Two', 'Four']);
  assert.ok(four.body.id);
});

test('the album order must be exactly the album\'s songs: missing, extra, duplicate and foreign ids are refused', async () => {
  const who = await account();
  const other = await account();
  const a = await album(who, 'Tallow Bay', ['One', 'Two', 'Three']);
  const [one, two, three] = a.songs;
  const stranger = await album(other, 'Else', ['Alien']);
  const before = (await Content.find({ albumId: a.id }).sort({ trackNumber: 1 }).lean()).map((s) => String(s._id));

  const missing = await putOrder(who, a.id, [one, two]);
  assertProblem(missing, 422, 'ALBUM_SONGS_MISMATCH');
  assert.deepEqual(missing.body.meta.missing, [three]);
  const extra = await putOrder(who, a.id, [one, two, three, stranger.songs[0]]);
  assertProblem(extra, 422, 'ALBUM_SONGS_MISMATCH');
  assert.deepEqual(extra.body.meta.unknown, [stranger.songs[0]]);
  assertProblem(await putOrder(who, a.id, [one, one, two, three]), 422, 'ALBUM_SONGS_MISMATCH');
  assertProblem(await putOrder(who, a.id, [one, two, '6650f1c2a4b7e9d3c1f0ffff']), 422, 'ALBUM_SONGS_MISMATCH');
  assertProblem(await putOrder(who, a.id, []), 422, 'ALBUM_SONGS_MISMATCH');
  assert.equal((await request(app).put(`/v1/me/albums/${a.id}/songs`).set(who.headers).send({})).status, 422);
  assert.deepEqual((await Content.find({ albumId: a.id }).sort({ trackNumber: 1 }).lean()).map((s) => String(s._id)), before, 'nothing changed');
});

test('someone else\'s album, an unknown album and a song id are all 404 ALBUM_NOT_FOUND', async () => {
  const who = await account();
  const other = await account();
  const theirs = await album(other, 'Theirs', ['x', 'y']);
  assertProblem(await putOrder(who, theirs.id, [theirs.songs[1], theirs.songs[0]]), 404, 'ALBUM_NOT_FOUND');
  assertProblem(await putOrder(who, '6650f1c2a4b7e9d3c1f0ffff', []), 404, 'ALBUM_NOT_FOUND');
  assertProblem(await putOrder(who, 'nope', []), 404, 'ALBUM_NOT_FOUND');
  assertProblem(await putOrder(who, theirs.songs[0], []), 404, 'ALBUM_NOT_FOUND');
  assert.deepEqual((await Content.find({ albumId: theirs.id }).sort({ trackNumber: 1 }).lean()).map((s) => String(s._id)), theirs.songs);
});

// ---------------------------------------------------------------------------
// Config, rate limits, the spec, units

test('GET /config shows the audio limits, from config', async () => {
  const res = await request(app).get('/v1/config').set({ 'X-Client-Platform': 'ios', 'X-Client-Version': '1.4.0' });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.limits.audioMaxBytes, 200 * 1024 * 1024);
  assert.equal(res.body.limits.audioMaxDurationMs, 30 * 60 * 1000);
  assert.equal(config.media.audioMaxBytes, 200 * 1024 * 1024);
});

test('rate limits: uploading audio is 30 an hour per account, with its own counter', async () => {
  const who = await account();
  const { body: post } = await createPost(who);
  const limited = createApp({
    trustProxy: 1,
    storage,
    postsRouter: createPostsRouter({ service }),
    postAudioRouter: createPostAudioRouter({ service, config: small, tmpDir: tmp }),
  });
  for (let i = 0; i < LIMITS.setPostAudio.points; i += 1) {
    const res = await putAudio(who, post.id, { target: limited, bytes: audioBytes('mp4', 200), fields: { durationMs: 1000 } });
    assert.equal(res.status, 200, `${i}: ${res.text}`);
  }
  const over = await putAudio(who, post.id, { target: limited, bytes: audioBytes('mp4', 200) });
  assertProblem(over, 429, 'RATE_LIMITED');
  assert.ok(Number(over.headers['retry-after']) >= 1);
  assert.equal((await request(limited).get(`/v1/me/posts/${post.id}`).set(who.headers)).status, 200, 'another operation has its own count');
  assert.deepEqual(tmpLeft(), []);
});

test('the spec: the Posting operations, their rate limits, the new codes and the config limits', () => {
  const operations = {
    createPost: ['/me/posts', 'post', 'createPost'],
    getPost: ['/me/posts/{postId}', 'get', 'getPost'],
    updatePost: ['/me/posts/{postId}', 'patch', 'updatePost'],
    deletePost: ['/me/posts/{postId}', 'delete', 'deletePost'],
    setPostAudio: ['/me/posts/{postId}/audio', 'put', 'setPostAudio'],
    setPostImage: ['/me/posts/{postId}/image', 'put', 'setPostImage'],
    publishPost: ['/me/posts/{postId}/publish', 'post', 'publishPost'],
    setAlbumSongs: ['/me/albums/{albumId}/songs', 'put', 'setAlbumSongs'],
  };
  assert.deepEqual(Object.keys(LIMITS).sort(), Object.keys(operations).sort());
  const windows = { '1m': 60, '1h': 3600 };
  for (const [operationId, [route, method]] of Object.entries(operations)) {
    const operation = spec.paths[route][method];
    assert.equal(operation.operationId, operationId);
    assert.deepEqual(operation.tags, ['Posting']);
    const [rule] = operation['x-rate-limit'];
    assert.deepEqual([rule.key, rule.limit, windows[rule.window]], ['account', LIMITS[operationId].points, LIMITS[operationId].durationSeconds], operationId);
    const names = operation.parameters.map((p) => (p.$ref ? spec.components.parameters[p.$ref.split('/').pop()] : p).name);
    const keyed = ['createPost', 'setPostAudio', 'setPostImage', 'publishPost'].includes(operationId);
    assert.equal(names.includes('Idempotency-Key'), keyed, operationId);
  }
  for (const code of ['POST_NOT_FOUND', 'POST_NOT_DRAFT', 'POST_PUBLISHING', 'ALBUM_NOT_FOUND', 'ALBUM_SONGS_MISMATCH', 'AUDIO_TOO_LONG', 'GUEST_NOT_ALLOWED', 'AUDIO_UNAVAILABLE']) {
    assert.ok(spec.components.schemas.ErrorCode.enum.includes(code), code);
  }
  const limits = spec.components.schemas.AppConfig.properties.limits.properties;
  assert.ok(limits.audioMaxBytes && limits.audioMaxDurationMs);
});

test('the indexes: a user\'s drafts newest first, and by status', async () => {
  await Post.init();
  const names = (await Post.collection.indexes()).map((i) => i.name);
  assert.ok(names.includes('owner_recent'));
  assert.ok(names.includes('owner_status'));
  assert.ok((await Content.collection.indexes()).some((i) => i.name === 'album_order'));
});

test('waveformFrom: the loudest sample of each slice; fewer samples than slices; none', () => {
  assert.deepEqual(waveformFrom([]), new Array(128).fill(0.5));
  const two = waveformFrom([0.25, 0.75]);
  assert.equal(two.length, 128);
  assert.deepEqual([two[0], two[63], two[64], two[127]], [0.25, 0.25, 0.75, 0.75]);
  const levels = new Array(1280).fill(0.1);
  levels[5] = 0.8; // slice 0 (samples 0-9)
  levels[1279] = 1; // slice 127
  levels[640 + 3] = 0.6; // slice 64
  const wave = waveformFrom(levels);
  assert.deepEqual([wave[0], wave[1], wave[64], wave[127]], [0.8, 0.1, 0.6, 1]);
  assert.equal(waveformFrom(new Array(300).fill(0)).every((v) => v === 0), true);
  assert.equal(waveformFrom([0.12345])[0], 0.123);
});

test('sniffAudio recognises the allowed kinds from their first bytes', () => {
  assert.equal(sniffAudio(audioBytes('mp4').subarray(0, 16)), 'mp4');
  assert.equal(sniffAudio(audioBytes('aac').subarray(0, 16)), 'aac');
  assert.equal(sniffAudio(audioBytes('mp3').subarray(0, 16)), 'mp3');
  assert.equal(sniffAudio(Buffer.from([0xff, 0xfb, 0x90, 0x00, 0, 0, 0, 0])), 'mp3', 'an MP3 frame with no tag');
  assert.equal(sniffAudio(audioBytes('wav').subarray(0, 16)), 'wav');
  assert.equal(sniffAudio(Buffer.from('<html>not audio</html>')), null);
  assert.equal(sniffAudio(Buffer.alloc(0)), null);
  assert.equal(sniffAudio(Buffer.from([0xff, 0xe1, 0, 0])), null, 'reserved layer');
});
