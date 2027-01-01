'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${name}`);
    console.error(`      ${err.stack || err.message}`);
  }
}

function collectJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.vercel') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectJsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    ended: false,
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    getHeader(k) {
      return this.headers[k.toLowerCase()];
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
    end() {
      this.ended = true;
      return this;
    },
  };
}

function matchesFilter(doc, filter) {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [k, v] of Object.entries(filter)) {
    if (k === '$or' && Array.isArray(v)) {
      if (!v.some((sub) => matchesFilter(doc, sub))) return false;
    } else if (v && typeof v === 'object' && Object.prototype.hasOwnProperty.call(v, '$ne')) {
      if (doc[k] === v.$ne) return false;
    } else if (doc[k] !== v) {
      return false;
    }
  }
  return true;
}

const originalLoad = Module._load;
const mockedModules = {
  bcryptjs: {
    async compare(plain, hash) {
      return hash === `mockhash:${plain}`;
    },
    async hash(plain) {
      return `mockhash:${plain}`;
    },
  },
  mongodb: {
    MongoClient: class MockMongoClient {},
  },
  '@azure/storage-blob': {
    BlobServiceClient: { fromConnectionString: () => ({}) },
    StorageSharedKeyCredential: class {},
    BlobSASPermissions: { parse: (p) => p },
    SASProtocol: { Https: 'https' },
    generateBlobSASQueryParameters: () => ({ toString: () => 'sig=mock' }),
  },
};

Module._load = function patchedLoad(request, parent, isMain) {
  if (Object.prototype.hasOwnProperty.call(mockedModules, request)) {
    try {
      return originalLoad.apply(this, arguments);
    } catch (_) {
      return mockedModules[request];
    }
  }
  return originalLoad.apply(this, arguments);
};

async function main() {
  console.log('Running MEMEsofRKD verification suite...\n');

  const jsFiles = collectJsFiles(ROOT);
  await runTest(`Syntax check across ${jsFiles.length} JavaScript files`, () => {
    for (const file of jsFiles) {
      execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    }
  });

  await runTest('No emojis present in frontend HTML/CSS/JS files', () => {
    const emojiRegex = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    const frontendFiles = [
      path.join(ROOT, 'index.html'),
      path.join(ROOT, 'admin.html'),
      path.join(ROOT, 'css', 'style.css'),
      ...collectJsFiles(path.join(ROOT, 'js')),
    ];
    for (const file of frontendFiles) {
      const content = fs.readFileSync(file, 'utf8');
      assert.strictEqual(
        emojiRegex.test(content),
        false,
        `Unexpected emoji character found in ${path.relative(ROOT, file)}`
      );
    }
  });

  await runTest('All DOM element IDs referenced in JS exist in HTML', () => {
    const getIds = (file) =>
      new Set([...fs.readFileSync(file, 'utf8').matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
    const indexIds = getIds(path.join(ROOT, 'index.html'));
    const adminIds = getIds(path.join(ROOT, 'admin.html'));
    const checks = [
      ['js/ui.js', indexIds],
      ['js/player.js', indexIds],
      ['js/app.js', indexIds],
      ['js/admin.js', adminIds],
    ];
    for (const [rel, ids] of checks) {
      const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      for (const m of content.matchAll(/getElementById\('([^']+)'\)/g)) {
        assert.ok(ids.has(m[1]), `Missing element id="${m[1]}" referenced in ${rel}`);
      }
    }
  });

  await runTest('Public index.html hides /admin link and nests comments inside player view', () => {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    assert.strictEqual(html.includes('/admin'), false, 'Public UI must not link to /admin');
    const postsIdx = html.indexOf('id="posts-view"');
    const playerIdx = html.indexOf('id="player-view"');
    const commentsIdx = html.indexOf('id="comments-section"');
    assert.ok(postsIdx > 0 && playerIdx > postsIdx && commentsIdx > playerIdx);
  });

  const validation = require('../lib/validation');

  await runTest('Blob validation & linked cover derivation enforce safe names and matching stems', () => {
    assert.strictEqual(validation.isValidBlobName('recording-final.m4a', 'audio'), true);
    assert.strictEqual(validation.isValidBlobName('meme-01.webp', 'picture'), true);
    assert.strictEqual(validation.isValidBlobName('anim.gif', 'picture'), true);
    assert.strictEqual(validation.isValidBlobName('../evil.jpg', 'picture'), false);
    assert.strictEqual(validation.isValidBlobName('script.js', 'picture'), false);
    assert.strictEqual(
      validation.deriveLinkedCoverBlobName('ptm-recording.m4a', 'IMG_9921.PNG'),
      'ptm-recording.png'
    );
  });

  process.env.AUTH_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.ADMIN_USERNAME = 'admin';
  process.env.ADMIN_PASSWORD_HASH = 'mockhash:SuperSecretPassword123!';
  process.env.APP_BASE_URL = 'http://localhost:3000';
  process.env.NODE_ENV = 'production';
  process.env.AUDIO_FAST_CACHE_BYTES = '524288';

  const auth = require('../lib/auth');

  // Mocked MongoDB & Azure
  const store = { recordings: [], likes: [], comments: [] };
  const mockCollections = {
    recordings: {
      find(filter = {}) {
        const matched = store.recordings.filter((r) => matchesFilter(r, filter));
        return {
          sort() { return this; },
          project() { return this; },
          async toArray() { return matched.map((x) => ({ ...x })); },
        };
      },
      async findOne(filter) {
        const found = store.recordings.find((r) => matchesFilter(r, filter));
        return found ? { ...found } : null;
      },
      async updateOne(filter, update) {
        const idx = store.recordings.findIndex((r) => matchesFilter(r, filter));
        if (idx === -1) return { matchedCount: 0 };
        store.recordings[idx] = { ...store.recordings[idx], ...(update.$set || {}) };
        return { matchedCount: 1 };
      },
      async findOneAndUpdate(filter, update) {
        const idx = store.recordings.findIndex((r) => matchesFilter(r, filter));
        if (idx === -1) return null;
        store.recordings[idx] = { ...store.recordings[idx], ...(update.$set || {}) };
        return { ...store.recordings[idx] };
      },
      async insertOne(doc) {
        if (store.recordings.some((r) => r.recordingId === doc.recordingId)) {
          const err = new Error('duplicate');
          err.code = 11000;
          throw err;
        }
        store.recordings.push({ ...doc });
      },
      async deleteOne(filter) {
        const idx = store.recordings.findIndex((r) => matchesFilter(r, filter));
        if (idx === -1) return { deletedCount: 0 };
        store.recordings.splice(idx, 1);
        return { deletedCount: 1 };
      },
    },
    likes: {
      async countDocuments(filter) {
        return store.likes.filter((l) => matchesFilter(l, filter)).length;
      },
      async findOne(filter) {
        return store.likes.find((l) => matchesFilter(l, filter)) || null;
      },
      async insertOne(doc) {
        if (store.likes.some((l) => l.recordingId === doc.recordingId && l.visitorId === doc.visitorId)) {
          const err = new Error('duplicate');
          err.code = 11000;
          throw err;
        }
        store.likes.push({ ...doc });
      },
      async deleteMany(filter) {
        store.likes = store.likes.filter((l) => !matchesFilter(l, filter));
      },
    },
    comments: {
      find(filter = {}) {
        const matched = store.comments.filter((c) => matchesFilter(c, filter));
        return {
          sort() { return this; },
          limit() { return this; },
          project() { return this; },
          async toArray() { return matched.map((x) => ({ ...x })); },
        };
      },
      async insertOne(doc) {
        store.comments.push({ ...doc });
      },
      async deleteMany(filter) {
        store.comments = store.comments.filter((c) => !matchesFilter(c, filter));
      },
    },
  };

  const mongoPath = require.resolve('../lib/mongodb');
  require.cache[mongoPath] = {
    id: mongoPath,
    filename: mongoPath,
    loaded: true,
    exports: { getCollections: async () => mockCollections },
  };

  const fakeAudioBuffer = Buffer.alloc(1048576, 65);
  const azureBlobs = {
    audio: [
      {
        name: 'morning-echoes.m4a',
        stem: 'morning-echoes',
        ext: '.m4a',
        lastModified: new Date('2026-12-30T10:00:00Z'),
        metadata: {},
      },
    ],
    covers: [
      {
        name: 'morning-echoes.jpg',
        stem: 'morning-echoes',
        ext: '.jpg',
        lastModified: new Date('2026-12-30T10:00:00Z'),
        metadata: {},
      },
    ],
    subtitles: [],
    pictures: [
      {
        name: 'weekend-meme.jpg',
        stem: 'weekend-meme',
        ext: '.jpg',
        lastModified: new Date('2026-12-31T12:00:00Z'),
        metadata: {},
      },
    ],
  };

  const azureMetadataWrites = [];
  const azurePath = require.resolve('../lib/azure');
  require.cache[azurePath] = {
    id: azurePath,
    filename: azurePath,
    loaded: true,
    exports: {
      async listContainerBlobs(container) {
        return azureBlobs[container] || [];
      },
      async setBlobMetadata(container, name, meta) {
        azureMetadataWrites.push({ container, name, meta });
        const list = azureBlobs[container] || [];
        const target = list.find((b) => b.name === name);
        if (target) target.metadata = { ...meta };
        return true;
      },
      async deleteBlobIfExists(container, name) {
        const list = azureBlobs[container] || [];
        const idx = list.findIndex((b) => b.name === name);
        if (idx === -1) return { container, blobName: name, deleted: false };
        list.splice(idx, 1);
        return { container, blobName: name, deleted: true };
      },
      async blobExists(container, name) {
        return (azureBlobs[container] || []).some((b) => b.name === name);
      },
      async ensureContainerExists() {
        return true;
      },
      async uploadBufferDirect(container, name, buffer) {
        const list = azureBlobs[container] || [];
        const existingIdx = list.findIndex((b) => b.name === name);
        const ext = path.extname(name);
        const item = { name, stem: name.slice(0, name.length - ext.length), ext, size: buffer.length, lastModified: new Date(), metadata: {} };
        if (existingIdx >= 0) list[existingIdx] = item; else list.push(item);
        return { container, blobName: name, size: buffer.length };
      },
      invalidateBlobCache() {},
      async getBlobProperties(container, name) {
        const list = azureBlobs[container] || [];
        const found = list.find((b) => b.name === name);
        if (!found) {
          const err = new Error(`Blob "${name}" was not found.`);
          err.code = 'BLOB_NOT_FOUND';
          throw err;
        }
        return { contentLength: found.size || fakeAudioBuffer.length, contentType: 'audio/mp4', etag: '"v1"', metadata: found.metadata || {} };
      },
      async downloadBlobRange(container, name, offset, count) {
        return fakeAudioBuffer.subarray(offset, offset + count);
      },
      async generateReadSasUrl(container, name, opts = {}) {
        const rscd = opts && opts.contentDisposition
          ? `&rscd=${encodeURIComponent(opts.contentDisposition)}`
          : '';
        return {
          url: `https://mock.blob.core.windows.net/${container}/${name}?sp=r${rscd}&sig=mock`,
          expiresAt: new Date(Date.now() + 900000).toISOString(),
        };
      },
      generateUploadSasUrl(container, name) {
        return {
          uploadUrl: `https://mock.blob.core.windows.net/${container}/${name}?sp=cw&sig=mock`,
          expiresAt: new Date(Date.now() + 300000).toISOString(),
          container,
          blobName: name,
        };
      },
      async downloadSmallTextBlob() {
        return 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello\n';
      },
    },
  };

  const songsHandler = require('../api/songs');
  const audioHandler = require('../api/audio');
  const audioFastHandler = require('../api/audio-fast');
  const likesHandler = require('../api/likes');
  const commentsHandler = require('../api/comments');
  const adminUploadHandler = require('../api/admin/upload');
  const adminManageHandler = require('../api/admin/manage');
  const adminCookie = `${auth.SESSION_COOKIE_NAME}=${encodeURIComponent(auth.createSessionToken('admin'))}`;

  await runTest('GET /api/songs persists Azure posts into MongoDB with unique postId and links covers', async () => {
    const res = createMockRes();
    await songsHandler({ method: 'GET', headers: {}, query: {} }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.recordings.length, 2);
    assert.strictEqual(store.recordings.length, 2, 'Discovered Azure posts must be persisted in MongoDB');

    const picPost = res.body.recordings.find((r) => r.postType === 'picture');
    const audioPost = res.body.recordings.find((r) => r.postType === 'audio');
    assert.ok(picPost && picPost.postId && picPost.pictureUrl.includes('/pictures/weekend-meme.jpg'));
    assert.ok(audioPost && audioPost.postId && audioPost.coverUrl.includes('/covers/morning-echoes.jpg'));
    assert.strictEqual(audioPost.fastStreamUrl, `/api/audio-fast?id=${audioPost.postId}`);
  });

  await runTest('POST /api/admin/upload links cover filename to audio stem and blocks mixed post types', async () => {
    // Cover linked to audio
    const coverRes = createMockRes();
    await adminUploadHandler(
      {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000', cookie: adminCookie },
        body: {
          postType: 'audio',
          mediaType: 'cover',
          linkedAudioBlob: 'class-ptm.m4a',
          fileName: 'random_photo_99.jpg',
          fileSize: 120000,
        },
      },
      coverRes
    );
    assert.strictEqual(coverRes.statusCode, 200);
    assert.strictEqual(coverRes.body.container, 'covers');
    assert.strictEqual(coverRes.body.blobName, 'class-ptm.jpg');

    // Reject picture inside audio post
    const badAudioPicRes = createMockRes();
    await adminUploadHandler(
      {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000', cookie: adminCookie },
        body: { postType: 'audio', mediaType: 'picture', fileName: 'meme.jpg', fileSize: 50000 },
      },
      badAudioPicRes
    );
    assert.strictEqual(badAudioPicRes.statusCode, 400);

    // Reject cover or audio inside picture post
    const badPicCoverRes = createMockRes();
    await adminUploadHandler(
      {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000', cookie: adminCookie },
        body: { postType: 'picture', mediaType: 'cover', fileName: 'cover.jpg', fileSize: 50000 },
      },
      badPicCoverRes
    );
    assert.strictEqual(badPicCoverRes.statusCode, 400);
  });

  await runTest('POST /api/admin/manage rejects mixed audio+picture payloads and links audio+cover in Azure & MongoDB', async () => {
    // Reject mixed audio + picture
    const mixedRes1 = createMockRes();
    await adminManageHandler(
      {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000', cookie: adminCookie },
        query: {},
        body: {
          postType: 'audio',
          title: 'Mixed Invalid',
          audioBlobName: 'class-ptm.m4a',
          coverBlobName: 'class-ptm.jpg',
          pictureBlobName: 'meme.jpg',
          status: 'published',
        },
      },
      mixedRes1
    );
    assert.strictEqual(mixedRes1.statusCode, 400);

    // Reject picture post with audio/cover
    const mixedRes2 = createMockRes();
    await adminManageHandler(
      {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000', cookie: adminCookie },
        query: {},
        body: {
          postType: 'picture',
          title: 'Mixed Picture Invalid',
          pictureBlobName: 'meme.jpg',
          coverBlobName: 'class-ptm.jpg',
          status: 'published',
        },
      },
      mixedRes2
    );
    assert.strictEqual(mixedRes2.statusCode, 400);

    // Valid audio post with linked cover
    azureBlobs.audio.push({ name: 'class-ptm.m4a', stem: 'class-ptm', ext: '.m4a', lastModified: new Date(), metadata: {} });
    azureBlobs.covers.push({ name: 'class-ptm.jpg', stem: 'class-ptm', ext: '.jpg', lastModified: new Date(), metadata: {} });

    const saveAudioRes = createMockRes();
    await adminManageHandler(
      {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000', cookie: adminCookie },
        query: {},
        body: {
          postType: 'audio',
          title: 'Class PTM Recording',
          description: 'Audio post with linked cover',
          audioBlobName: 'class-ptm.m4a',
          coverBlobName: 'class-ptm.jpg',
          duration: 320,
          status: 'published',
        },
      },
      saveAudioRes
    );
    assert.strictEqual(saveAudioRes.statusCode, 201);
    const createdPost = saveAudioRes.body.recording;
    assert.ok(createdPost.postId && createdPost.postId === createdPost.recordingId);
    assert.strictEqual(createdPost.coverBlobName, 'class-ptm.jpg');
    assert.strictEqual(createdPost.pictureBlobName, null);

    // Verify Azure metadata linked audio <-> cover with the exact postId
    const audioMetaWrite = azureMetadataWrites.find(
      (w) => w.container === 'audio' && w.name === 'class-ptm.m4a'
    );
    const coverMetaWrite = azureMetadataWrites.find(
      (w) => w.container === 'covers' && w.name === 'class-ptm.jpg'
    );
    assert.ok(audioMetaWrite && audioMetaWrite.meta.postid === createdPost.postId);
    assert.strictEqual(audioMetaWrite.meta.coverblob, 'class-ptm.jpg');
    assert.ok(coverMetaWrite && coverMetaWrite.meta.postid === createdPost.postId);
    assert.strictEqual(coverMetaWrite.meta.audioblob, 'class-ptm.m4a');
  });

  await runTest('Likes and comments bind strictly to each postId and never leak across posts', async () => {
    const postA = store.recordings[0].postId;
    const postB = store.recordings[1].postId;
    assert.notStrictEqual(postA, postB);

    // Like postA
    const likeResA = createMockRes();
    await likesHandler(
      {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000' },
        body: { postId: postA, visitorId: 'vis_1234567890abcdef' },
      },
      likeResA
    );
    assert.strictEqual(likeResA.statusCode, 201);
    assert.strictEqual(likeResA.body.count, 1);

    // Check postB still has 0 likes
    const likeResB = createMockRes();
    await likesHandler(
      { method: 'GET', headers: {}, query: { id: postB, visitorId: 'vis_1234567890abcdef' } },
      likeResB
    );
    assert.strictEqual(likeResB.statusCode, 200);
    assert.strictEqual(likeResB.body.count, 0);

    // Comment on postA
    const cmtResA = createMockRes();
    await commentsHandler(
      {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000' },
        body: { postId: postA, displayName: 'Shaurya', text: 'Only for post A!' },
      },
      cmtResA
    );
    assert.strictEqual(cmtResA.statusCode, 201);
    assert.strictEqual(cmtResA.body.comment.postId, postA);

    // Check postB has 0 comments
    const cmtGetB = createMockRes();
    await commentsHandler({ method: 'GET', headers: {}, query: { id: postB } }, cmtGetB);
    assert.strictEqual(cmtGetB.statusCode, 200);
    assert.strictEqual(cmtGetB.body.comments.length, 0);
  });

  await runTest('GET /api/audio-fast caches opening window (206) and redirects later ranges (307)', async () => {
    const resWindow = createMockRes();
    await audioFastHandler(
      { method: 'GET', headers: { range: 'bytes=0-511' }, query: { id: 'morning-echoes' } },
      resWindow
    );
    assert.strictEqual(resWindow.statusCode, 206);
    assert.strictEqual(resWindow.getHeader('content-range'), 'bytes 0-511/1048576');
    assert.ok(resWindow.getHeader('cache-control').includes('s-maxage=600'));
    assert.strictEqual(resWindow.body.length, 512);

    const resBeyond = createMockRes();
    await audioFastHandler(
      { method: 'GET', headers: { range: 'bytes=600000-' }, query: { id: 'morning-echoes' } },
      resBeyond
    );
    assert.strictEqual(resBeyond.statusCode, 307);
    assert.ok(resBeyond.getHeader('location').includes('morning-echoes.m4a?sp=r'));
  });

  await runTest('GET /api/audio?download=1 redirects (307) to Azure SAS with attachment Content-Disposition', async () => {
    const dlRes = createMockRes();
    await audioHandler(
      { method: 'GET', headers: {}, query: { id: 'morning-echoes', download: '1' } },
      dlRes
    );
    assert.strictEqual(dlRes.statusCode, 307);
    const loc = dlRes.getHeader('location') || '';
    assert.ok(loc.includes('morning-echoes.m4a'));
    assert.ok(loc.includes('rscd=attachment'));
  });

  await runTest('DELETE /api/admin/manage permanently deletes post from MongoDB, its likes/comments, and its Azure media blobs', async () => {
    const audioDoc = store.recordings.find((r) => r.audioBlobName === 'class-ptm.m4a');
    assert.ok(audioDoc, 'Expected class-ptm audio post to exist before delete');
    const targetId = audioDoc.postId;

    // Seed a like and comment on this post
    store.likes.push({ postId: targetId, recordingId: targetId, visitorId: 'vis_delete_test_001', createdAt: new Date() });
    store.comments.push({ commentId: 'cmt_del_1', postId: targetId, recordingId: targetId, displayName: 'Tester', text: 'Bye', moderationStatus: 'approved', createdAt: new Date() });

    const delRes = createMockRes();
    await adminManageHandler(
      {
        method: 'DELETE',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000', cookie: adminCookie },
        query: { id: targetId },
      },
      delRes
    );
    assert.strictEqual(delRes.statusCode, 200);
    assert.strictEqual(delRes.body.deletedPostId, targetId);
    assert.ok(delRes.body.deletedBlobs.some((b) => b.container === 'audio' && b.blobName === 'class-ptm.m4a'));
    assert.ok(delRes.body.deletedBlobs.some((b) => b.container === 'covers' && b.blobName === 'class-ptm.jpg'));
    assert.strictEqual(azureBlobs.audio.some((b) => b.name === 'class-ptm.m4a'), false);
    assert.strictEqual(azureBlobs.covers.some((b) => b.name === 'class-ptm.jpg'), false);
    assert.strictEqual(store.recordings.some((r) => r.postId === targetId), false);
    assert.strictEqual(store.likes.some((l) => l.postId === targetId), false);
    assert.strictEqual(store.comments.some((c) => c.postId === targetId), false);

    // Also delete the picture post and verify Azure pictures blob is removed
    const picDoc = store.recordings.find((r) => r.pictureBlobName === 'weekend-meme.jpg');
    assert.ok(picDoc);
    const delPicRes = createMockRes();
    await adminManageHandler(
      {
        method: 'DELETE',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000', cookie: adminCookie },
        query: { id: picDoc.postId },
      },
      delPicRes
    );
    assert.strictEqual(delPicRes.statusCode, 200);
    assert.strictEqual(azureBlobs.pictures.some((b) => b.name === 'weekend-meme.jpg'), false);
    assert.strictEqual(store.recordings.some((r) => r.postId === picDoc.postId), false);
  });

  await runTest('POST /api/admin/upload verify rejects missing Azure blobs and links verified audio+cover', async () => {
    // Missing blob must fail verification with 404 (never falsely show Uploaded)
    const missingRes = createMockRes();
    await adminUploadHandler(
      {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000', cookie: adminCookie },
        body: { action: 'verify', postType: 'audio', mediaType: 'audio', blobName: 'never-uploaded.m4a' },
      },
      missingRes
    );
    assert.strictEqual(missingRes.statusCode, 404);

    // Saving a post whose audio file is missing in Azure must be rejected with 400
    const ghostSaveRes = createMockRes();
    await adminManageHandler(
      {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000', cookie: adminCookie },
        query: {},
        body: {
          postType: 'audio',
          title: 'Ghost Audio',
          audioBlobName: 'never-uploaded.m4a',
          status: 'published',
        },
      },
      ghostSaveRes
    );
    assert.strictEqual(ghostSaveRes.statusCode, 400);

    // Verified cover linked to existing audio succeeds and writes Azure metadata
    const okVerifyRes = createMockRes();
    await adminUploadHandler(
      {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000', cookie: adminCookie },
        body: {
          action: 'verify',
          postType: 'audio',
          mediaType: 'cover',
          blobName: 'morning-echoes.jpg',
          linkedAudioBlob: 'morning-echoes.m4a',
        },
      },
      okVerifyRes
    );
    assert.strictEqual(okVerifyRes.statusCode, 200);
    assert.strictEqual(okVerifyRes.body.verified, true);
    assert.strictEqual(okVerifyRes.body.linked, true);
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
