/**
 * Posting (docs/api/paths/posts.yaml): a user makes a song or story as a draft in `posts`, uploads its audio and
 * cover, and publishes it, which creates the normal `contents` item the player plays. The rules only: no HTTP; the
 * database, storage, clock and ids are injected. Accounts only (the routes refuse guests).
 *
 * - A post is the owner's alone. Someone else's post, an unknown id and an id in no known format are all 404
 *   POST_NOT_FOUND, so the answer never says whether an id exists.
 * - Only a draft can change (metadata, audio, cover, discard). A published post, or one being published, is 409
 *   POST_NOT_DRAFT.
 * - Audio: the app sends the file, its length (`durationMs`) and the loudness it sampled while recording (`levels`,
 *   0 to 1, about 20 a second). There is no audio processing on the server (no ffmpeg), so the length is trusted
 *   within the limits, the file is only checked by its type and its first bytes, and the 128-level waveform is made
 *   from `levels`: the loudest sample in each of 128 equal slices. A file without levels (an imported one) gets a
 *   flat waveform. The audio is `ready` at once.
 * - The cover goes through the profile photo pipeline (square crop, EXIF removed, sizes, palette, BlurHash).
 * - Publishing needs a ready audio and a title. It is idempotent: a post that is already published answers with its
 *   content again. A song on an album goes last on it (`trackNumber` = highest + 1).
 */
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { ApiError } = require('../../lib/problem');
const { processImage } = require('../../lib/images');
const { logger: defaultLogger } = require('../../lib/logger');
const { config: defaultConfig } = require('../../config');
const { storage: defaultStorage } = require('../../providers/storage');
const { toImage } = require('../users/service');
const { toContent } = require('../content/service');
const defaultContents = require('../content/repo');
const defaultPosts = require('./repo');

const WAVEFORM_LEVELS = 128;
/** Most numbers in `levels`: 20 a second for 30 minutes is 36000; a little more is tolerated. */
const LEVELS_MAX = 40000;
const TITLE_MAX = 100;
const GENRE_MAX = 50;
const LOCATION_MAX = 100;
const TAG_MAX = 30;
const TAGS_MAX = 10;
const TRACK_ID_MAX = 64;
/** A publish that started this long ago and never finished (the process died) can be taken over. */
const PUBLISH_STALE_MS = 2 * 60 * 1000;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** The audio types the app may send, the kind of bytes each must start with, and the stored file's extension. */
const AUDIO_TYPES = Object.freeze({
  'audio/mp4': { kind: 'mp4', ext: 'm4a' },
  'audio/x-m4a': { kind: 'mp4', ext: 'm4a' },
  'audio/m4a': { kind: 'mp4', ext: 'm4a' },
  'audio/aac': { kind: 'aac', ext: 'aac' },
  'audio/mpeg': { kind: 'mp3', ext: 'mp3' },
  'audio/wav': { kind: 'wav', ext: 'wav' },
});

const problem = (status, code, title, detail, extra = {}) => new ApiError({ status, code, title, detail, ...extra });
const postNotFound = () => problem(404, 'POST_NOT_FOUND', 'Post not found', 'This post no longer exists.');
const notDraft = () => problem(409, 'POST_NOT_DRAFT', 'This post is already published',
  'Only a draft can be changed. A published post is now a normal song or story.');
const publishing = () => problem(409, 'POST_PUBLISHING', 'This post is being published', 'Try again in a moment.');
const albumNotFound = () => problem(404, 'ALBUM_NOT_FOUND', 'Album not found', 'This album does not exist or is not yours.');
const fieldFailed = (errors) => problem(422, 'VALIDATION_FAILED', 'Some details need fixing', undefined, { errors });
const fieldError = (field, message, code = 'VALIDATION_FAILED', meta) => ({ field, code, message, ...(meta ? { meta } : {}) });

const length = (text) => [...text].length;

/** Which kind of audio these first bytes are: 'mp4', 'aac', 'mp3', 'wav', or null for anything else. */
function sniffAudio(head) {
  if (head.length >= 12 && head.toString('latin1', 4, 8) === 'ftyp') return 'mp4';
  if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WAVE') return 'wav';
  if (head.length >= 3 && head.toString('latin1', 0, 3) === 'ID3') return 'mp3';
  if (head.length >= 2 && head[0] === 0xff) {
    if ((head[1] & 0xf6) === 0xf0) return 'aac'; // ADTS: sync, layer bits 00
    // An MPEG audio frame: sync, a real version and a real layer.
    if ((head[1] & 0xe0) === 0xe0 && ((head[1] >> 3) & 3) !== 1 && ((head[1] >> 1) & 3) !== 0) return 'mp3';
  }
  return null;
}

/**
 * The 128 levels of the waveform: each is the loudest of the samples in its slice of `levels`. With fewer samples
 * than slices, each slice takes the sample at its place; with none, the waveform is flat at 0.5.
 * @param {number[]} levels values from 0 to 1
 * @returns {number[]} 128 values from 0 to 1, to 3 decimals
 */
function waveformFrom(levels) {
  const n = levels.length;
  if (n === 0) return new Array(WAVEFORM_LEVELS).fill(0.5);
  const out = [];
  for (let i = 0; i < WAVEFORM_LEVELS; i += 1) {
    const start = Math.min(n - 1, Math.floor((i * n) / WAVEFORM_LEVELS));
    const end = Math.min(n, Math.max(start + 1, Math.floor(((i + 1) * n) / WAVEFORM_LEVELS)));
    let loudest = 0;
    for (let j = start; j < end; j += 1) if (levels[j] > loudest) loudest = levels[j];
    out.push(Math.round(loudest * 1000) / 1000);
  }
  return out;
}

/** The first bytes of a file. */
async function headOf(file) {
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buffer, 0, 16, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * @param {{posts?: object, contents?: object, storage?: object, config?: object, now?: () => number,
 *   logger?: object, newId?: () => string}} [deps]
 */
function createPostsService({
  posts = defaultPosts,
  contents = defaultContents,
  storage = defaultStorage,
  config = defaultConfig,
  now = Date.now,
  logger = defaultLogger,
  newId = () => crypto.randomBytes(12).toString('hex'),
} = {}) {
  const urlFor = (key) => storage.publicUrl(key);
  const audioMaxBytes = () => config.media.audioMaxBytes;
  const audioMaxDurationMs = () => config.media.audioMaxDurationMs;

  /** The spec's `Post` for a stored post. */
  function toPost(doc) {
    const { audio } = doc;
    return {
      id: String(doc._id),
      type: doc.type,
      status: doc.status,
      title: doc.title ?? null,
      albumId: doc.albumId ? String(doc.albumId) : null,
      genre: doc.genre ?? null,
      tags: Array.isArray(doc.tags) ? [...doc.tags] : [],
      location: doc.location ?? null,
      backgroundTrackId: doc.backgroundTrackId ?? null,
      reduceNoise: doc.reduceNoise === true,
      audio: audio ? { mimeType: audio.mimeType, sizeBytes: audio.sizeBytes, durationMs: audio.durationMs, status: audio.status } : null,
      waveform: Array.isArray(doc.waveform) ? [...doc.waveform] : null,
      image: toImage(doc.image, urlFor),
      contentId: doc.contentId ? String(doc.contentId) : null,
      createdAt: new Date(doc.createdAt).toISOString(),
      updatedAt: new Date(doc.updatedAt).toISOString(),
      publishedAt: doc.publishedAt ? new Date(doc.publishedAt).toISOString() : null,
    };
  }

  /** Delete a folder in storage; a failure is logged, never thrown (the database is already right). */
  async function discard(prefix, userId) {
    if (!prefix) return;
    try {
      await storage.removePrefix(prefix);
    } catch (err) {
      logger.warn({ err, userId: String(userId) }, 'could not delete post files');
    }
  }
  const audioFolder = (audio) => (audio && typeof audio.key === 'string' ? path.posix.dirname(audio.key) : null);

  /** The owner's post (any status), or 404. */
  async function owned(userId, postId) {
    const post = await posts.findOwned({ ownerId: userId, postId });
    if (!post) throw postNotFound();
    return post;
  }

  /** After a write that needs a draft found nothing: 404 if there is no such post, else 409. */
  async function whyNotDraft(userId, postId) {
    await owned(userId, postId);
    return notDraft();
  }

  /**
   * Check the metadata fields in `input` (only those present) and give them as stored. Collects every problem.
   * @returns {Promise<{set: object, unset: object}>}
   */
  async function cleanFields(userId, type, input) {
    const set = {};
    const unset = {};
    const errors = [];
    const text = (name, max, label) => {
      if (!Object.hasOwn(input, name)) return;
      const value = input[name];
      if (value === null) {
        unset[name] = '';
        return;
      }
      const trimmed = String(value).trim();
      if (CONTROL_CHARS.test(trimmed) || length(trimmed) > max) {
        errors.push(fieldError(`/${name}`, `${label} can have up to ${max} characters.`));
      } else if (trimmed === '') {
        unset[name] = '';
      } else {
        set[name] = trimmed;
      }
    };
    text('title', TITLE_MAX, 'The title');
    text('genre', GENRE_MAX, 'The genre');
    text('location', LOCATION_MAX, 'The location');
    text('backgroundTrackId', TRACK_ID_MAX, 'The background track id');
    if (Object.hasOwn(input, 'tags')) {
      const seen = new Set();
      const tags = [];
      let bad = !Array.isArray(input.tags);
      for (const raw of bad ? [] : input.tags) {
        const tag = String(raw).trim();
        if (tag === '') continue;
        if (CONTROL_CHARS.test(tag) || length(tag) > TAG_MAX) {
          bad = true;
          break;
        }
        if (!seen.has(tag.toLowerCase())) {
          seen.add(tag.toLowerCase());
          tags.push(tag);
        }
      }
      if (bad || tags.length > TAGS_MAX) errors.push(fieldError('/tags', `Use up to ${TAGS_MAX} tags of up to ${TAG_MAX} characters.`));
      else set.tags = tags;
    }
    if (Object.hasOwn(input, 'reduceNoise')) {
      if (typeof input.reduceNoise === 'boolean') set.reduceNoise = input.reduceNoise;
      else errors.push(fieldError('/reduceNoise', 'This must be true or false.'));
    }
    if (Object.hasOwn(input, 'albumId')) {
      if (input.albumId === null) {
        unset.albumId = '';
      } else if (type === 'story') {
        errors.push(fieldError('/albumId', 'Only songs can be put on an album.'));
      } else if (!(await posts.findOwnedAlbum({ ownerId: userId, albumId: input.albumId }))) {
        errors.push(fieldError('/albumId', 'Choose one of your own albums.', 'ALBUM_NOT_FOUND'));
      } else {
        set.albumId = String(input.albumId).toLowerCase();
      }
    }
    if (errors.length > 0) throw fieldFailed(errors);
    return { set, unset };
  }

  /**
   * POST /me/posts.
   * @returns {Promise<object>} `Post`
   */
  async function create({ userId, input }) {
    const { type, ...rest } = input;
    const { set } = await cleanFields(userId, type, rest);
    const doc = await posts.create({ ownerId: userId, type, status: 'draft', ...set });
    return toPost(doc);
  }

  /** GET /me/posts/{postId}. @returns {Promise<object>} `Post` */
  async function get({ userId, postId }) {
    return toPost(await owned(userId, postId));
  }

  /** Throws unless the post is the owner's draft: used before an upload is read. */
  async function assertDraft({ userId, postId }) {
    const post = await owned(userId, postId);
    if (post.status !== 'draft') throw notDraft();
  }

  /** PATCH /me/posts/{postId}. @returns {Promise<object>} `Post` */
  async function update({ userId, postId, input }) {
    const post = await owned(userId, postId);
    if (post.status !== 'draft') throw notDraft();
    const { set, unset } = await cleanFields(userId, post.type, input);
    const doc = await posts.updateDraft({ ownerId: userId, postId, set, unset });
    if (!doc) throw await whyNotDraft(userId, postId);
    return toPost(doc);
  }

  /** DELETE /me/posts/{postId}: a draft and its stored files. */
  async function discardDraft({ userId, postId }) {
    const post = await owned(userId, postId);
    if (post.status !== 'draft') throw notDraft();
    const deleted = await posts.deleteDraft({ ownerId: userId, postId });
    if (!deleted) throw await whyNotDraft(userId, postId);
    await discard(audioFolder(deleted.audio), userId);
    await discard(deleted.image && deleted.image.path, userId);
  }

  /**
   * PUT /me/posts/{postId}/audio.
   * @param {{userId: string, postId: string, file?: {path: string, size: number, mimetype: string},
   *   durationMs: unknown, levels?: unknown}} input `file` is already on disk (the route streamed it there)
   * @returns {Promise<object>} `Post`
   */
  async function setAudio({ userId, postId, file, durationMs, levels }) {
    await assertDraft({ userId, postId });
    if (file && file.size > audioMaxBytes()) {
      throw problem(413, 'PAYLOAD_TOO_LARGE', 'Payload too large', undefined, { meta: { maxBytes: audioMaxBytes() } });
    }
    const errors = [];
    if (!file || !file.size) errors.push(fieldError('/file', 'Send the recording as the "file" part.'));
    const type = file && file.size ? AUDIO_TYPES[String(file.mimetype).toLowerCase()] : undefined;
    if (file && file.size && !type) {
      throw problem(415, 'UNSUPPORTED_MEDIA_TYPE', 'Unsupported media type', 'Send an M4A, AAC, MP3 or WAV recording.');
    }

    // The length, whole milliseconds, as a number or its text (a form field).
    const ms = typeof durationMs === 'number' ? durationMs : (/^\d{1,12}$/.test(String(durationMs)) ? Number(durationMs) : NaN);
    let tooLong = false;
    if (!Number.isInteger(ms) || ms < 1) {
      errors.push(fieldError('/durationMs', 'Send the length of the recording in milliseconds.'));
    } else if (ms > audioMaxDurationMs()) {
      tooLong = true;
      errors.push(fieldError('/durationMs', 'This recording is longer than allowed.', 'AUDIO_TOO_LONG', { maxDurationMs: audioMaxDurationMs() }));
    }

    let samples = [];
    if (levels !== undefined && levels !== null && levels !== '') {
      let parsed = levels;
      if (typeof levels === 'string') {
        try {
          parsed = JSON.parse(levels);
        } catch {
          parsed = null;
        }
      }
      if (!Array.isArray(parsed) || parsed.length > LEVELS_MAX ||
          parsed.some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1)) {
        errors.push(fieldError('/levels', 'Send a JSON array of numbers from 0 to 1.'));
      } else {
        samples = parsed;
      }
    }

    if (errors.length > 0) {
      if (tooLong && errors.length === 1) {
        throw problem(422, 'AUDIO_TOO_LONG', 'Recording too long',
          `Recordings can be up to ${Math.round(audioMaxDurationMs() / 60000)} minutes.`,
          { errors, meta: { maxDurationMs: audioMaxDurationMs() } });
      }
      throw fieldFailed(errors);
    }

    // The bytes must be what the type says (the header alone proves nothing).
    if (sniffAudio(await headOf(file.path)) !== type.kind) {
      throw problem(415, 'UNSUPPORTED_MEDIA_TYPE', 'Unsupported media type', 'This file is not the kind of audio it says it is.');
    }

    const folder = `audio/${String(userId).toLowerCase()}/${String(postId).toLowerCase()}/${newId()}`;
    const key = `${folder}/audio.${type.ext}`;
    try {
      await storage.putFile(key, file.path);
    } catch (err) {
      await discard(folder, userId);
      throw err;
    }
    const audio = {
      key,
      mimeType: String(file.mimetype).toLowerCase(),
      sizeBytes: file.size,
      durationMs: ms,
      status: 'ready',
      uploadedAt: new Date(now()),
    };
    let saved;
    try {
      saved = await posts.replaceOnDraft({ ownerId: userId, postId, set: { audio, waveform: waveformFrom(samples) } });
    } catch (err) {
      await discard(folder, userId);
      throw err;
    }
    if (!saved) {
      await discard(folder, userId);
      throw await whyNotDraft(userId, postId);
    }
    await discard(audioFolder(saved.before.audio), userId);
    return toPost(saved.after);
  }

  /**
   * PUT /me/posts/{postId}/image: the cover, made as a profile photo is (square crop).
   * @param {{userId: string, postId: string, file?: {buffer: Buffer}, crop?: string}} input
   * @returns {Promise<object>} `Post`
   */
  async function setImage({ userId, postId, file, crop }) {
    await assertDraft({ userId, postId });
    if (!file) throw fieldFailed([fieldError('/file', 'Send the cover as the "file" part.')]);
    const processed = await processImage(file.buffer, crop, 'avatar');
    const folder = `covers/${String(userId).toLowerCase()}/${newId()}`;
    try {
      for (const variant of processed.variants) await storage.put(`${folder}/${variant.width}.jpg`, variant.body);
    } catch (err) {
      await discard(folder, userId);
      throw err;
    }
    const image = {
      path: folder,
      width: processed.width,
      height: processed.height,
      variants: processed.variants.map(({ width, height }) => ({ width, height })),
      updatedAt: new Date(now()),
    };
    if (processed.palette) image.palette = processed.palette;
    if (processed.blurhash) image.blurhash = processed.blurhash;
    let saved;
    try {
      saved = await posts.replaceOnDraft({ ownerId: userId, postId, set: { image } });
    } catch (err) {
      await discard(folder, userId);
      throw err;
    }
    if (!saved) {
      await discard(folder, userId);
      throw await whyNotDraft(userId, postId);
    }
    await discard(saved.before.image && saved.before.image.path, userId);
    return toPost(saved.after);
  }

  /** The published content of a post. */
  async function contentOf(post) {
    const content = post.contentId ? await posts.findContent(post.contentId) : null;
    if (!content) throw problem(404, 'CONTENT_NOT_FOUND', 'Content not found', 'This item no longer exists.');
    return toContent(content);
  }

  /**
   * POST /me/posts/{postId}/publish.
   * @returns {Promise<object>} `Content`
   */
  async function publish({ userId, postId }) {
    let post = await owned(userId, postId);
    if (post.status === 'published') return contentOf(post);

    const errors = [];
    if (!post.audio || post.audio.status !== 'ready') {
      errors.push(fieldError('/audio', 'Add the recording before publishing.', 'AUDIO_UNAVAILABLE'));
    }
    if (typeof post.title !== 'string' || post.title.trim() === '') errors.push(fieldError('/title', 'Add a title before publishing.'));
    if (errors.length > 0) throw fieldFailed(errors);

    const claimed = await posts.claimPublish({
      ownerId: userId, postId, now: new Date(now()), staleBefore: new Date(now() - PUBLISH_STALE_MS),
    });
    if (!claimed) {
      post = await owned(userId, postId);
      if (post.status === 'published') return contentOf(post);
      throw publishing();
    }
    post = claimed;

    let created = null;
    let albumCounted = false;
    try {
      let album = null;
      let trackNumber;
      if (post.albumId) {
        album = await posts.findOwnedAlbum({ ownerId: userId, albumId: post.albumId });
        if (!album) throw fieldFailed([fieldError('/albumId', 'Choose one of your own albums.', 'ALBUM_NOT_FOUND')]);
        trackNumber = (await posts.lastTrackNumber({ ownerId: userId, albumId: post.albumId })) + 1;
      }
      const at = new Date(now());
      const fields = {
        ownerId: post.ownerId,
        type: post.type,
        title: post.title.trim(),
        durationSec: Math.max(1, Math.round(post.audio.durationMs / 1000)),
        audio: { ...post.audio },
        waveform: post.waveform,
        publishedAt: at,
      };
      if (post.image) {
        const image = {
          url: urlFor(`${post.image.path}/${post.image.width}.jpg`),
          width: post.image.width,
          height: post.image.height,
        };
        if (post.image.palette) image.palette = post.image.palette;
        if (post.image.blurhash) image.blurhash = post.image.blurhash;
        fields.image = image;
      }
      if (post.genre) fields.genre = post.genre;
      if (Array.isArray(post.tags) && post.tags.length > 0) fields.tags = post.tags;
      if (post.location) fields.location = post.location;
      if (post.backgroundTrackId) fields.backgroundTrackId = post.backgroundTrackId;
      if (post.reduceNoise === true) fields.reduceNoise = true;
      if (album) {
        fields.albumId = post.albumId;
        fields.trackNumber = trackNumber;
      }
      created = await posts.createContent(fields);
      if (album) {
        await posts.addToAlbumCount({ albumId: post.albumId, delta: 1 });
        albumCounted = true;
      }
      await posts.finishPublish({ postId, contentId: created._id, publishedAt: at });
    } catch (err) {
      try {
        if (albumCounted) await posts.addToAlbumCount({ albumId: post.albumId, delta: -1 });
        if (created) await posts.deleteContent(created._id);
        await posts.releasePublish(postId);
      } catch (cleanup) {
        logger.warn({ err: cleanup, postId: String(postId) }, 'could not undo a failed publish');
      }
      throw err;
    }
    return toContent(created);
  }

  /**
   * PUT /me/albums/{albumId}/songs: the album's whole song order.
   * @param {{userId: string, albumId: string, songIds: string[]}} input
   * @returns {Promise<{albumId: string, songIds: string[]}>} `AlbumSongs`
   */
  async function setAlbumSongs({ userId, albumId, songIds }) {
    const album = await posts.findOwnedAlbum({ ownerId: userId, albumId });
    if (!album) throw albumNotFound();
    const current = (await contents.albumSongs({ albumId, ownerId: userId })).map((song) => String(song._id).toLowerCase());
    const wanted = songIds.map((id) => String(id).toLowerCase());
    const wantedSet = new Set(wanted);
    const currentSet = new Set(current);
    const missing = current.filter((id) => !wantedSet.has(id));
    const unknown = [...wantedSet].filter((id) => !currentSet.has(id));
    if (wantedSet.size !== wanted.length || missing.length > 0 || unknown.length > 0) {
      throw problem(422, 'ALBUM_SONGS_MISMATCH', 'The song list does not match the album',
        'Send every song on the album exactly once, in the order to play them.',
        { meta: { missing, unknown, duplicates: wantedSet.size !== wanted.length } });
    }
    await posts.setAlbumOrder({ albumId, ownerId: userId, songIds: wanted });
    return { albumId: String(albumId).toLowerCase(), songIds: wanted };
  }

  return { create, get, update, discardDraft, assertDraft, setAudio, setImage, publish, setAlbumSongs, toPost };
}

module.exports = {
  createPostsService, sniffAudio, waveformFrom, AUDIO_TYPES, WAVEFORM_LEVELS, LEVELS_MAX, PUBLISH_STALE_MS,
  ...createPostsService(),
};
