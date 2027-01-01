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

  await runTest('Blob validation supports audio, covers, pictures, and subtitles safely', () => {
    assert.strictEqual(validation.isValidBlobName('recording-final.m4a', 'audio'), true);
    assert.strictEqual(validation.isValidBlobName('meme-01.webp', 'picture'), true);
    assert.strictEqual(validation.isValidBlobName('anim.gif', 'picture'), true);
    assert.strictEqual(validation.isValidBlobName('../evil.jpg', 'picture'), false);
    assert.strictEqual(validation.isValidBlobName('script.js', 'picture'), false);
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
      find() {
        return {
          sort() { return this; },
          project() { return this; },
          async toArray() { return store.recordings.map((x) => ({ ...x })); },
        };
      },
      async findOne(filter) {
        return store.recordings.find((r) => r.recordingId === filter.recordingId) || null;
      },
      async updateOne() { return { matchedCount: 0 }; },
      async insertOne(doc) { store.recordings.push({ ...doc }); },
      async deleteOne() { return { deletedCount: 1 }; },
    },
    likes: {
      async countDocuments(filter) { return store.likes.filter((l) => l.recordingId === filter.recordingId).length; },
      async findOne() { return null; },
      async insertOne(doc) { store.likes.push({ ...doc }); },
      async deleteMany() {},
    },
    comments: {
      find(filter) {
        const matched = store.comments.filter((c) => c.recordingId === filter.recordingId);
        return {
          sort() { return this; },
          limit() { return this; },
          project() { return this; },
          async toArray() { return matched; },
        };
      },
      async insertOne(doc) { store.comments.push({ ...doc }); },
      async deleteMany() {},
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
    audio: [{ name: 'morning-echoes.m4a', stem: 'morning-echoes', ext: '.m4a', lastModified: new Date('2026-12-30T10:00:00Z') }],
    covers: [],
    subtitles: [],
    pictures: [{ name: 'weekend-meme.jpg', stem: 'weekend-meme', ext: '.jpg', lastModified: new Date('2026-12-31T12:00:00Z') }],
  };

  const azurePath = require.resolve('../lib/azure');
  require.cache[azurePath] = {
    id: azurePath,
    filename: azurePath,
    loaded: true,
    exports: {
      async listContainerBlobs(container) {
        return azureBlobs[container] || [];
      },
      async blobExists(container, name) {
        return (azureBlobs[container] || []).some((b) => b.name === name);
      },
      async getBlobProperties() {
        return { contentLength: fakeAudioBuffer.length, contentType: 'audio/mp4', etag: '"v1"' };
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
  const audioFastHandler = require('../api/audio-fast');
  const adminUploadHandler = require('../api/admin/upload');
  const adminManageHandler = require('../api/admin/manage');

  await runTest('GET /api/songs discovers both audio posts and picture posts from Azure', async () => {
    const res = createMockRes();
    await songsHandler({ method: 'GET', headers: {}, query: {} }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.recordings.length, 2);
    const picPost = res.body.recordings.find((r) => r.postType === 'picture');
    const audioPost = res.body.recordings.find((r) => r.postType === 'audio');
    assert.ok(picPost && picPost.pictureUrl.includes('/pictures/weekend-meme.jpg'));
    assert.ok(audioPost && audioPost.fastStreamUrl === '/api/audio-fast?id=morning-echoes');
  });

  await runTest('GET /api/audio-fast caches opening window on Vercel Edge (206) and redirects later ranges (307) to Azure SAS', async () => {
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

  await runTest('Authenticated admin can request upload SAS for pictures container and save a picture post', async () => {
    const cookie = `${auth.SESSION_COOKIE_NAME}=${encodeURIComponent(auth.createSessionToken('admin'))}`;

    const upRes = createMockRes();
    await adminUploadHandler(
      {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000', cookie },
        body: { mediaType: 'picture', fileName: 'Funny Post.png', fileSize: 250000 },
      },
      upRes
    );
    assert.strictEqual(upRes.statusCode, 200);
    assert.strictEqual(upRes.body.container, 'pictures');
    assert.strictEqual(upRes.body.blobName, 'funny-post.png');

    const saveRes = createMockRes();
    await adminManageHandler(
      {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000', cookie },
        query: {},
        body: {
          postType: 'picture',
          title: 'Weekend Mood',
          description: 'Fresh picture post.',
          pictureBlobName: 'funny-post.png',
          status: 'published',
        },
      },
      saveRes
    );
    assert.strictEqual(saveRes.statusCode, 201);
    assert.strictEqual(saveRes.body.recording.postType, 'picture');
    assert.strictEqual(saveRes.body.recording.pictureBlobName, 'funny-post.png');
  });

  const audioHandler = require('../api/audio');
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

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
