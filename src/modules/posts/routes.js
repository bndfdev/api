const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const multer = require('multer');
const { ApiError } = require('../../lib/problem');
const { asyncHandler } = require('../../lib/asyncHandler');
const { sha256 } = require('../../lib/secrets');
const { config: defaultConfig } = require('../../config');
const { rateLimit, byUser } = require('../../middleware/rateLimit');
const defaultAuth = require('../../middleware/requireAuth');
const { accountOnly } = require('../../middleware/requireAuth');
const { idempotency: defaultIdempotency } = require('../../middleware/idempotency');
const { createPostsService } = require('./service');

/**
 * Each operation's `x-rate-limit` (docs/api/paths/posts.yaml), per account. Each operation has its own counter.
 * Uploads and publishing are the costly ones, so they are limited by the hour.
 */
const LIMITS = Object.freeze({
  createPost: { name: 'posts-create:account', points: 60, durationSeconds: 60 * 60, key: byUser },
  getPost: { name: 'posts-get:account', points: 120, durationSeconds: 60, key: byUser },
  updatePost: { name: 'posts-update:account', points: 120, durationSeconds: 60, key: byUser },
  deletePost: { name: 'posts-delete:account', points: 60, durationSeconds: 60, key: byUser },
  setPostAudio: { name: 'posts-audio:account', points: 30, durationSeconds: 60 * 60, key: byUser },
  setPostImage: { name: 'posts-image:account', points: 60, durationSeconds: 60 * 60, key: byUser },
  publishPost: { name: 'posts-publish:account', points: 30, durationSeconds: 60 * 60, key: byUser },
  setAlbumSongs: { name: 'albums-songs:account', points: 60, durationSeconds: 60, key: byUser },
});

/** Room, beside the file, for the form's other fields (`durationMs`, `levels`) and the multipart framing. */
const FORM_ALLOWANCE = 2 * 1024 * 1024;
const LEVELS_FIELD_MAX = 1024 * 1024;
const privateCache = 'private, no-cache';

/** The uploaded cover, from the spec validator's multipart parsing (in memory, 10 MB), as the profile photos do. */
function takeImage(req, res, next) {
  const file = (req.files || []).find((f) => f.fieldname === 'file');
  if (file) {
    req.uploadedFile = file;
    req.body.file = sha256(file.buffer);
  }
  next();
}

/**
 * The posting operations the spec validator parses (`docs/api/paths/posts.yaml`, tag Posting; the audio upload has its
 * own router, below). Account-only: guests get 403 GUEST_NOT_ALLOWED.
 * @param {{service?: object, auth?: {requireAuth: Function}, idempotency?: Function, storeFactory?: Function}} [deps]
 *   Without `service`, the real one is built when the first request arrives. `storeFactory` replaces the rate
 *   limiters' counter store (tests).
 */
function createPostsRouter({ service, auth = defaultAuth, idempotency = defaultIdempotency, storeFactory } = {}) {
  const { requireAuth } = auth;
  let built = service;
  const svc = () => (built ??= createPostsService());
  const router = express.Router();
  const limit = Object.fromEntries(Object.entries(LIMITS)
    .map(([operation, rule]) => [operation, rateLimit({ ...rule, ...(storeFactory ? { storeFactory } : {}) })]));
  const user = (req) => req.auth.userId;

  // POST /me/posts: 201 with the new draft.
  router.post('/me/posts', requireAuth, accountOnly, limit.createPost, idempotency, asyncHandler(async (req, res) => {
    res.set('Cache-Control', privateCache).status(201).json(await svc().create({ userId: user(req), input: req.body }));
  }));

  router.get('/me/posts/:postId', requireAuth, accountOnly, limit.getPost, asyncHandler(async (req, res) => {
    res.set('Cache-Control', privateCache).json(await svc().get({ userId: user(req), postId: req.params.postId }));
  }));

  router.patch('/me/posts/:postId', requireAuth, accountOnly, limit.updatePost, asyncHandler(async (req, res) => {
    res.set('Cache-Control', privateCache).json(await svc().update({ userId: user(req), postId: req.params.postId, input: req.body }));
  }));

  router.delete('/me/posts/:postId', requireAuth, accountOnly, limit.deletePost, asyncHandler(async (req, res) => {
    await svc().discardDraft({ userId: user(req), postId: req.params.postId });
    res.status(204).end();
  }));

  // PUT /me/posts/{postId}/image: the cover.
  router.put('/me/posts/:postId/image', requireAuth, accountOnly, limit.setPostImage, takeImage, idempotency,
    asyncHandler(async (req, res) => {
      const post = await svc().setImage({
        userId: user(req), postId: req.params.postId, file: req.uploadedFile, crop: req.body.crop,
      });
      res.set('Cache-Control', privateCache).json(post);
    }));

  // POST /me/posts/{postId}/publish: the same content again when it is already published.
  router.post('/me/posts/:postId/publish', requireAuth, accountOnly, limit.publishPost, idempotency,
    asyncHandler(async (req, res) => {
      res.set('Cache-Control', privateCache).json(await svc().publish({ userId: user(req), postId: req.params.postId }));
    }));

  // PUT /me/albums/{albumId}/songs: the album's whole song order.
  router.put('/me/albums/:albumId/songs', requireAuth, accountOnly, limit.setAlbumSongs, asyncHandler(async (req, res) => {
    res.set('Cache-Control', privateCache).json(await svc().setAlbumSongs({
      userId: user(req), albumId: req.params.albumId, songIds: req.body.songIds,
    }));
  }));

  return router;
}

/** Where uploads wait while they are read: a folder of this machine's temporary files. */
const defaultTmpDir = () => path.join(os.tmpdir(), 'bondfire-uploads');

/** Stream a file through SHA-256. */
function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (chunk) => hash.update(chunk)).on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

const tooLarge = (maxBytes) => new ApiError({
  status: 413, code: 'PAYLOAD_TOO_LARGE', title: 'Payload too large', meta: { maxBytes },
});

/**
 * `PUT /me/posts/{postId}/audio` (`docs/api/paths/posts.yaml`: setPostAudio). It sits before the spec validator
 * (src/app.js, src/middleware/validate.js), which reads uploads into memory and allows only 10 MB: the audio can be
 * 200 MB, so it is streamed to a temporary file here, then handed to storage, and the temporary file is always
 * deleted. Checks that need no body come first: the account, the rate limit, a draft of this owner, and the size
 * the request announces, so nothing is read for a request that would be refused anyway.
 * @param {{service?: object, auth?: {requireAuth: Function}, idempotency?: Function, storeFactory?: Function,
 *   config?: object, tmpDir?: string}} [deps]
 */
function createPostAudioRouter({
  service, auth = defaultAuth, idempotency = defaultIdempotency, storeFactory, config = defaultConfig, tmpDir = defaultTmpDir(),
} = {}) {
  const { requireAuth } = auth;
  let built = service;
  const svc = () => (built ??= createPostsService());
  const router = express.Router();
  const limiter = rateLimit({ ...LIMITS.setPostAudio, ...(storeFactory ? { storeFactory } : {}) });
  const maxBytes = () => config.media.audioMaxBytes;

  let upload;
  const uploader = () => {
    fs.mkdirSync(tmpDir, { recursive: true });
    upload ??= multer({
      storage: multer.diskStorage({ destination: tmpDir, filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}.part`) }),
      limits: { fileSize: maxBytes() + 1, files: 1, fields: 4, fieldSize: LEVELS_FIELD_MAX, parts: 6 },
    }).single('file');
    return upload;
  };

  /** The request, with the file streamed to disk, or the problem the spec describes. */
  const readUpload = (req, res, next) => {
    const announced = Number(req.get('content-length'));
    if (Number.isFinite(announced) && announced > maxBytes() + FORM_ALLOWANCE) return next(tooLarge(maxBytes()));
    if (!req.is('multipart/form-data')) {
      return next(new ApiError({
        status: 415, code: 'UNSUPPORTED_MEDIA_TYPE', title: 'Unsupported media type', detail: 'Send multipart/form-data with "file", "durationMs" and "levels".',
      }));
    }
    return uploader()(req, res, (err) => {
      if (!err) return next();
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE' || err.code === 'LIMIT_FIELD_VALUE') return next(tooLarge(maxBytes()));
        return next(new ApiError({
          status: 422, code: 'VALIDATION_FAILED', title: 'Some details need fixing',
          errors: [{ field: '/file', code: 'VALIDATION_FAILED', message: 'Send one "file" part and the fields durationMs and levels.' }],
        }));
      }
      return next(new ApiError({ status: 400, code: 'MALFORMED_REQUEST', title: 'Malformed request', detail: 'The upload could not be read.' }));
    });
  };

  /** Delete the temporary file when the response is done, whatever the outcome. */
  const cleanUp = (req, res, next) => {
    const remove = () => {
      if (req.file) fs.rmSync(req.file.path, { force: true });
    };
    // Before the response is sent, so a client that has the answer never finds the file; 'close' covers a dropped connection.
    const end = res.end;
    res.end = function endAfterCleanUp(...args) {
      remove();
      return end.apply(this, args);
    };
    res.on('close', remove);
    next();
  };

  /** What the idempotency check compares: a fingerprint of the file (streamed), the length and the levels. */
  const fingerprint = asyncHandler(async (req, res, next) => {
    const body = req.body || {};
    req.form = { durationMs: body.durationMs, levels: body.levels };
    req.body = {
      file: req.file ? await hashFile(req.file.path) : null,
      durationMs: body.durationMs ?? null,
      levels: typeof body.levels === 'string' ? sha256(body.levels) : null,
    };
    next();
  });

  router.all('/me/posts/:postId/audio', (req, res, next) => {
    if (req.method === 'PUT') return next();
    return next(new ApiError({
      status: 405, code: 'METHOD_NOT_ALLOWED', title: 'Method not allowed', detail: 'This method is not supported for the resource.',
      headers: { Allow: 'PUT' },
    }));
  });

  router.put(
    '/me/posts/:postId/audio',
    requireAuth,
    accountOnly,
    limiter,
    asyncHandler(async (req, res, next) => {
      await svc().assertDraft({ userId: req.auth.userId, postId: req.params.postId });
      next();
    }),
    cleanUp,
    readUpload,
    fingerprint,
    idempotency,
    asyncHandler(async (req, res) => {
      const post = await svc().setAudio({
        userId: req.auth.userId,
        postId: req.params.postId,
        file: req.file ? { path: req.file.path, size: req.file.size, mimetype: req.file.mimetype } : undefined,
        durationMs: req.form.durationMs,
        levels: req.form.levels,
      });
      res.set('Cache-Control', privateCache).json(post);
    }),
  );

  return router;
}

module.exports = { createPostsRouter, createPostAudioRouter, LIMITS, router: createPostsRouter(), audioRouter: createPostAudioRouter() };
