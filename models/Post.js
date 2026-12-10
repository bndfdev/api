const mongoose = require('mongoose');

const TYPES = ['song', 'story'];
const STATUSES = ['draft', 'publishing', 'published'];
const AUDIO_STATUSES = ['processing', 'ready', 'failed'];

// A post a user is making (v1, POST /me/posts): the draft workspace for a song or story, kept apart from `contents`
// so a draft never shows up in the Profile, the player or any other read of published content. Publishing creates
// the `contents` row (POST /me/posts/{postId}/publish) and links it here with `contentId`.
const postSchema = new mongoose.Schema({
  ownerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  type: { type: String, enum: TYPES, required: true },
  // `draft` -> `publishing` (claimed by one publish call, `publishingAt`) -> `published` (`contentId` set).
  status: { type: String, enum: STATUSES, default: 'draft', required: true },
  publishingAt: { type: Date },
  title: { type: String, default: null },
  albumId: { type: mongoose.Schema.Types.ObjectId, default: null },
  genre: { type: String, default: null },
  tags: { type: [String], default: [] },
  location: { type: String, default: null },
  backgroundTrackId: { type: String, default: null },
  reduceNoise: { type: Boolean, default: false },
  // The audio file, as `contents.audio` keeps it (models/Content.js): by storage key, never an address.
  audio: {
    type: new mongoose.Schema({
      key: { type: String, required: true },
      mimeType: { type: String, required: true },
      sizeBytes: { type: Number, required: true, min: 1 },
      durationMs: { type: Number, required: true, min: 1 },
      status: { type: String, enum: AUDIO_STATUSES, required: true },
      uploadedAt: { type: Date, required: true },
    }, { _id: false }),
    default: undefined,
  },
  // 128 levels from 0 to 1, made from the levels the phone sampled.
  waveform: { type: [Number], default: undefined },
  // The cover, stored as profile photos are (users.avatar): a folder of JPEG sizes in storage, with its palette
  // and BlurHash. Publishing copies it to the content item as an address.
  image: {
    type: new mongoose.Schema({
      path: { type: String, required: true },
      width: { type: Number, required: true },
      height: { type: Number, required: true },
      variants: {
        type: [new mongoose.Schema({ width: Number, height: Number }, { _id: false })],
        default: [],
      },
      palette: {
        type: new mongoose.Schema({
          version: { type: Number, required: true },
          seed: { type: String, required: true },
          accent: { type: String, required: true },
          neutral: { type: Boolean, required: true },
        }, { _id: false }),
        default: undefined,
      },
      blurhash: { type: String },
      updatedAt: { type: Date },
    }, { _id: false }),
    default: undefined,
  },
  contentId: { type: mongoose.Schema.Types.ObjectId, default: null },
  publishedAt: { type: Date },
}, { collection: 'posts', timestamps: true });

// "My drafts, newest first" and the owner check of every read.
postSchema.index({ ownerId: 1, createdAt: -1, _id: -1 }, { name: 'owner_recent' });
// Finds a post stuck in `publishing` (a publish that died), and a user's posts by status.
postSchema.index({ ownerId: 1, status: 1 }, { name: 'owner_status' });

module.exports = mongoose.models.Post || mongoose.model('Post', postSchema);
module.exports.TYPES = TYPES;
module.exports.STATUSES = STATUSES;
