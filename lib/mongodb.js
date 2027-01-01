'use strict';

const { MongoClient } = require('mongodb');
const { validateMongoConfig } = require('./config');

/**
 * Cached MongoDB connection helper tailored for Vercel Serverless Functions.
 * Reuses pooled connections across warm invocations and creates required indexes once.
 */

const globalCache = globalThis.__memesOfRkdMongo || {
  client: null,
  promise: null,
  indexesReady: false,
};
globalThis.__memesOfRkdMongo = globalCache;

async function getMongoClient() {
  const { uri } = validateMongoConfig();

  if (globalCache.client) {
    return globalCache.client;
  }

  if (!globalCache.promise) {
    const client = new MongoClient(uri, {
      maxPoolSize: 10,
      minPoolSize: 0,
      serverSelectionTimeoutMS: 5000,
      socketTimeoutMS: 20000,
    });
    globalCache.promise = client
      .connect()
      .then((connected) => {
        globalCache.client = connected;
        return connected;
      })
      .catch((err) => {
        globalCache.promise = null;
        throw err;
      });
  }

  return globalCache.promise;
}

async function getDb() {
  const { database } = validateMongoConfig();
  const client = await getMongoClient();
  const db = client.db(database);

  if (!globalCache.indexesReady) {
    await ensureIndexes(db);
    globalCache.indexesReady = true;
  }

  return db;
}

async function ensureIndexes(db) {
  await Promise.all([
    db.collection('recordings').createIndexes([
      { key: { recordingId: 1 }, name: 'uniq_recording_id', unique: true },
      { key: { postId: 1 }, name: 'idx_post_id' },
      { key: { audioBlobName: 1 }, name: 'idx_audio_blob' },
      { key: { pictureBlobName: 1 }, name: 'idx_picture_blob' },
      { key: { status: 1, createdAt: -1 }, name: 'idx_status_created' },
    ]),
    db.collection('likes').createIndexes([
      { key: { recordingId: 1, visitorId: 1 }, name: 'uniq_recording_visitor', unique: true },
      { key: { postId: 1, visitorId: 1 }, name: 'idx_likes_post_visitor' },
      { key: { recordingId: 1 }, name: 'idx_likes_recording' },
    ]),
    db.collection('comments').createIndexes([
      { key: { commentId: 1 }, name: 'uniq_comment_id', unique: true },
      { key: { recordingId: 1, moderationStatus: 1, createdAt: -1 }, name: 'idx_comments_recording_status' },
      { key: { postId: 1, moderationStatus: 1, createdAt: -1 }, name: 'idx_comments_post_status' },
    ]),
  ]);
}

async function getCollections() {
  const db = await getDb();
  return {
    recordings: db.collection('recordings'),
    likes: db.collection('likes'),
    comments: db.collection('comments'),
  };
}

module.exports = {
  getMongoClient,
  getDb,
  getCollections,
  ensureIndexes,
};
