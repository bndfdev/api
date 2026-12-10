/**
 * The `posts` collection (models/Post.js): the drafts a user is making. Plain objects out. Every write that depends
 * on a post still being a draft says so in its filter, so two requests at once cannot both win.
 *
 * It also holds the few `contents` reads and writes that publishing needs (the user's albums, the next track
 * number, the new song itself), so the change to `contents` stays in one place for review. Reads of the album's
 * songs are `src/modules/content/repo.js`.
 */
const Post = require('../../../models/Post');
const Content = require('../../../models/Content');

const OBJECT_ID = /^[0-9a-f]{24}$/i;
const validIds = (...ids) => ids.every((id) => OBJECT_ID.test(String(id)));

/** @returns {Promise<object>} the new draft */
async function create(fields) {
  const doc = await Post.create(fields);
  return doc.toObject();
}

/** The post, if this owner has it (any status); else null. */
function findOwned({ ownerId, postId }) {
  if (!validIds(ownerId, postId)) return Promise.resolve(null);
  return Post.findOne({ _id: postId, ownerId }).lean();
}

/**
 * Change a draft. `set` and `unset` are field maps; null when the post is not this owner's or not a draft.
 * @returns {Promise<object | null>} the draft after the change
 */
function updateDraft({ ownerId, postId, set = {}, unset = {} }) {
  if (!validIds(ownerId, postId)) return Promise.resolve(null);
  const update = {};
  if (Object.keys(set).length > 0) update.$set = set;
  if (Object.keys(unset).length > 0) update.$unset = unset;
  return Post.findOneAndUpdate({ _id: postId, ownerId, status: 'draft' }, update, { returnDocument: 'after' }).lean();
}

/**
 * Replace a draft's audio and waveform, or its image.
 * @returns {Promise<{before: object, after: object} | null>} the draft before and after; null when not a draft of this owner
 */
async function replaceOnDraft({ ownerId, postId, set }) {
  if (!validIds(ownerId, postId)) return null;
  const before = await Post.findOneAndUpdate({ _id: postId, ownerId, status: 'draft' }, { $set: set }, { returnDocument: 'before' }).lean();
  if (!before) return null;
  return { before, after: await Post.findById(postId).lean() };
}

/** Delete a draft. @returns {Promise<object | null>} the deleted post; null when not a draft of this owner */
function deleteDraft({ ownerId, postId }) {
  if (!validIds(ownerId, postId)) return Promise.resolve(null);
  return Post.findOneAndDelete({ _id: postId, ownerId, status: 'draft' }).lean();
}

/**
 * Take the right to publish: a draft, or a post whose last publish started before `staleBefore` and never finished.
 * @returns {Promise<object | null>} the post, now `publishing`; null when someone else holds it or it is published
 */
function claimPublish({ ownerId, postId, now, staleBefore }) {
  if (!validIds(ownerId, postId)) return Promise.resolve(null);
  return Post.findOneAndUpdate(
    { _id: postId, ownerId, $or: [{ status: 'draft' }, { status: 'publishing', publishingAt: { $lt: staleBefore } }] },
    { $set: { status: 'publishing', publishingAt: now } },
    { returnDocument: 'after' },
  ).lean();
}

function finishPublish({ postId, contentId, publishedAt }) {
  return Post.updateOne(
    { _id: postId, status: 'publishing' },
    { $set: { status: 'published', contentId, publishedAt }, $unset: { publishingAt: '' } },
  );
}

function releasePublish(postId) {
  return Post.updateOne({ _id: postId, status: 'publishing' }, { $set: { status: 'draft' }, $unset: { publishingAt: '' } });
}

// --- contents ---------------------------------------------------------------------------------------------------

/** The owner's album with this id, else null. */
function findOwnedAlbum({ ownerId, albumId }) {
  if (!validIds(ownerId, albumId)) return Promise.resolve(null);
  return Content.findOne({ _id: albumId, ownerId, type: 'album' }, { title: 1, songCount: 1 }).lean();
}

/** The highest track number on the album's songs (0 when it has none). */
async function lastTrackNumber({ ownerId, albumId }) {
  const [top] = await Content.find({ albumId, ownerId, type: 'song' }, { trackNumber: 1 })
    .sort({ trackNumber: -1 }).limit(1).lean();
  return top && Number.isInteger(top.trackNumber) ? top.trackNumber : 0;
}

/** @returns {Promise<object>} the new `contents` item */
async function createContent(fields) {
  const doc = await Content.create(fields);
  return doc.toObject();
}

function deleteContent(contentId) {
  return Content.deleteOne({ _id: contentId });
}

/** Add `delta` to the album's `songCount` (a missing count counts as 0). */
function addToAlbumCount({ albumId, delta }) {
  return Content.updateOne({ _id: albumId, type: 'album' }, [{ $set: { songCount: { $max: [0, { $add: [{ $ifNull: ['$songCount', 0] }, delta] }] } } }], { updatePipeline: true });
}

/** Give the album's songs these track numbers (1, 2, 3, ... in the order given) and set its `songCount`. */
async function setAlbumOrder({ albumId, ownerId, songIds }) {
  const ops = songIds.map((id, i) => ({
    updateOne: { filter: { _id: id, albumId, ownerId, type: 'song' }, update: { $set: { trackNumber: i + 1 } } },
  }));
  if (ops.length > 0) await Content.bulkWrite(ops, { ordered: true });
  await Content.updateOne({ _id: albumId, ownerId, type: 'album' }, { $set: { songCount: songIds.length } });
}

/** @returns {Promise<object | null>} one content item by id, any owner */
function findContent(contentId) {
  if (!validIds(contentId)) return Promise.resolve(null);
  return Content.findById(contentId).lean();
}

module.exports = {
  create, findOwned, updateDraft, replaceOnDraft, deleteDraft, claimPublish, finishPublish, releasePublish,
  findOwnedAlbum, lastTrackNumber, createContent, deleteContent, addToAlbumCount, setAlbumOrder, findContent,
};
