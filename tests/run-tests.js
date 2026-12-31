'use strict';

/**
 * Automated verification suite for MEMEsofRKD.
 * Verifies:
 *  - JavaScript syntax across all backend and frontend files
 *  - No emojis in frontend UI, no /admin link exposed in public UI, comments nested inside player view
 *  - Config validation, input/blob/WebVTT validation, rate limiting, origin checks
 *  - Signed session cookies and admin auth guards
 *  - Direct Azure Blob Storage discovery (even without MongoDB entries) + mocked API handler flows
 */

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

  await runTest('Public index.html hides /admin link and nests comments inside player view', () => {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    assert.strictEqual(html.includes('/admin'), false, 'Public UI must not link to /admin');
    const postsIdx = html.indexOf('id="posts-view"');
    const playerIdx = html.indexOf('id="player-view"');
    const commentsIdx = html.indexOf('id="comments-section"');
    assert.ok(postsIdx > 0 && playerIdx > postsIdx && commentsIdx > playerIdx);
  });

  const validation = require('../lib/validation');

  await runTest('Blob name validation blocks traversal and invalid extensions', () => {
    assert.strictEqual(validation.isValidBlobName('recording-final.m4a', 'audio'), true);
    assert.strictEqual(validation.isValidBlobName('cover_01.jpg', 'cover'), true);
    assert.strictEqual(validation.isValidBlobName('recording-final.vtt', 'subtitle'), true);
    assert.strictEqual(validation.isValidBlobName('../secret.m4a', 'audio'), false);
    assert.strictEqual(validation.isValidBlobName('sub/recording.m4a', 'audio'), false);
    assert.strictEqual(validation.isValidBlobName('script.js', 'audio'), false);
    assert.strictEqual(validation.isValidBlobName('recording.mp3', 'subtitle'), false);
  });

  await runTest('Automatic subtitle filename and recordingId derivation work cleanly', () => {
    assert.strictEqual(validation.deriveSubtitleBlobName('recording-final.m4a'), 'recording-final.vtt');
    assert.strictEqual(validation.deriveRecordingIdFromBlobName('Late_Night_Mix.m4a'), 'late_night_mix');
    assert.strictEqual(validation.formatTitleFromBlobName('late-night-mix.m4a'), 'Late Night Mix');
  });

  await runTest('WebVTT validator accepts valid VTT and rejects malformed files', () => {
    const validVtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nWelcome to MEMEsofRKD.\n';
    const badVtt = '<html><body>Not subtitles</body></html>';
    assert.strictEqual(validation.validateWebVttContent(validVtt).valid, true);
    assert.strictEqual(validation.validateWebVttContent(badVtt).valid, false);
  });

  await runTest('Comment validation enforces length limits and honeypot spam trap', () => {
    const ok = validation.validateCommentPayload({
      recordingId: 'morning-echoes',
      displayName: 'Aarav',
      text: 'Really enjoyed the calm pacing of this recording.',
      website: '',
    });
    assert.strictEqual(ok.valid, true);

    const spam = validation.validateCommentPayload({
      recordingId: 'morning-echoes',
      displayName: 'Bot',
      text: 'Nice track',
      website: 'https://spam.example',
    });
    assert.strictEqual(spam.valid, false);
  });

  const config = require('../lib/config');
  await runTest('Missing required environment variables throw CONFIG_MISSING', () => {
    const saved = process.env.MONGODB_URI;
    delete process.env.MONGODB_URI;
    let caught = null;
    try {
      config.validateMongoConfig();
    } catch (err) {
      caught = err;
    } finally {
      if (saved !== undefined) process.env.MONGODB_URI = saved;
    }
    assert.ok(caught && caught.code === 'CONFIG_MISSING');
  });

  const rateLimit = require('../lib/rateLimit');
  await runTest('Rate limiter enforces request cap and returns Retry-After', () => {
    rateLimit.resetRateLimits();
    const fakeReq = { headers: { 'x-forwarded-for': '203.0.113.10' } };
    assert.strictEqual(rateLimit.checkRateLimit(fakeReq, { bucket: 'test', limit: 1, windowMs: 60000 }).allowed, true);
    const blocked = rateLimit.checkRateLimit(fakeReq, { bucket: 'test', limit: 1, windowMs: 60000 });
    assert.strictEqual(blocked.allowed, false);
    assert.ok(blocked.retryAfterSeconds >= 1);
  });

  process.env.AUTH_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.ADMIN_USERNAME = 'admin';
  process.env.ADMIN_PASSWORD_HASH = 'mockhash:SuperSecretPassword123!';
  process.env.APP_BASE_URL = 'http://localhost:3000';
  process.env.NODE_ENV = 'production';

  const auth = require('../lib/auth');
  await runTest('Signed admin session tokens verify cleanly and reject tampering', () => {
    const token = auth.createSessionToken('admin');
    assert.strictEqual(auth.verifySessionToken(token).sub, 'admin');
    assert.strictEqual(auth.verifySessionToken(token + 'x'), null);
    const res = createMockRes();
    auth.setSessionCookie(res, token);
    const setCookie = res.getHeader('set-cookie');
    assert.ok(setCookie.includes('HttpOnly') && setCookie.includes('SameSite=Strict') && setCookie.includes('Secure'));
  });

  const responses = require('../lib/responses');
  await runTest('Origin check permits same-origin POST and blocks cross-origin POST', () => {
    const okRes = createMockRes();
    assert.strictEqual(
      responses.verifyOrigin({ method: 'POST', headers: { origin: 'http://localhost:3000', host: 'localhost:3000' } }, okRes),
      true
    );
    const badRes = createMockRes();
    assert.strictEqual(
      responses.verifyOrigin({ method: 'POST', headers: { origin: 'https://evil.example', host: 'localhost:3000' } }, badRes),
      false
    );
    assert.strictEqual(badRes.statusCode, 403);
  });

  // Mocked direct-from-Azure + MongoDB integration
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
      async findOne(filter) {
        return store.likes.find((l) => l.recordingId === filter.recordingId && l.visitorId === filter.visitorId) || null;
      },
      async insertOne(doc) {
        if (store.likes.some((l) => l.recordingId === doc.recordingId && l.visitorId === doc.visitorId)) {
          const err = new Error('Dup');
          err.code = 11000;
          throw err;
        }
        store.likes.push({ ...doc });
      },
      async deleteMany() {},
    },
    comments: {
      find(filter) {
        const matched = store.comments.filter((c) => c.recordingId === filter.recordingId && c.moderationStatus === 'approved');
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

  const azureBlobs = {
    audio: [
      { name: 'morning-echoes.m4a', stem: 'morning-echoes', ext: '.m4a', lastModified: new Date('2026-12-30T10:00:00Z') },
      { name: 'rain-on-tin.mp3', stem: 'rain-on-tin', ext: '.mp3', lastModified: new Date('2026-12-31T10:00:00Z') },
    ],
    covers: [{ name: 'morning-echoes.jpg', stem: 'morning-echoes', ext: '.jpg', lastModified: new Date() }],
    subtitles: [{ name: 'morning-echoes.vtt', stem: 'morning-echoes', ext: '.vtt', lastModified: new Date() }],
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
      async generateReadSasUrl(container, name) {
        return {
          url: `https://mock.blob.core.windows.net/${container}/${name}?sp=r&sig=mock`,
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
        return 'WEBVTT\n\n00:00:00.500 --> 00:00:03.000\nMorning light.\n';
      },
    },
  };

  const songsHandler = require('../api/songs');
  const audioHandler = require('../api/audio');
  const subtitlesHandler = require('../api/subtitles');
  const likesHandler = require('../api/likes');
  const commentsHandler = require('../api/comments');
  const adminManageHandler = require('../api/admin/manage');
  const adminUploadHandler = require('../api/admin/upload');

  await runTest('GET /api/songs pulls audio posts directly from Azure even with empty MongoDB', async () => {
    const res = createMockRes();
    await songsHandler({ method: 'GET', headers: {}, query: {} }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.recordings.length, 2);
    assert.strictEqual(res.body.recordings[0].recordingId, 'rain-on-tin');
    assert.strictEqual(res.body.recordings[1].recordingId, 'morning-echoes');
    assert.ok(res.body.recordings[1].coverUrl.includes('morning-echoes.jpg'));
  });

  await runTest('GET /api/audio streams directly from Azure-discovered recordingId', async () => {
    const res = createMockRes();
    await audioHandler({ method: 'GET', headers: {}, query: { id: 'rain-on-tin' } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.ok(res.body.url.includes('rain-on-tin.mp3'));
  });

  await runTest('GET /api/subtitles auto-detects .vtt and handles missing .vtt for Azure posts', async () => {
    const foundRes = createMockRes();
    await subtitlesHandler({ method: 'GET', headers: {}, query: { id: 'morning-echoes' } }, foundRes);
    assert.strictEqual(foundRes.body.subtitleAvailable, true);

    const missingRes = createMockRes();
    await subtitlesHandler({ method: 'GET', headers: {}, query: { id: 'rain-on-tin' } }, missingRes);
    assert.strictEqual(missingRes.body.subtitleAvailable, false);
  });

  await runTest('Likes and comments work on Azure-discovered posts', async () => {
    const likeRes = createMockRes();
    await likesHandler(
      {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000' },
        body: { recordingId: 'rain-on-tin', visitorId: 'vis_1234567890abcdef' },
      },
      likeRes
    );
    assert.strictEqual(likeRes.statusCode, 201);

    const cmtRes = createMockRes();
    await commentsHandler(
      {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000' },
        body: { recordingId: 'rain-on-tin', displayName: 'Meera', text: 'So relaxing.', website: '' },
      },
      cmtRes
    );
    assert.strictEqual(cmtRes.statusCode, 201);
  });

  await runTest('Unauthenticated requests to admin endpoints remain blocked with 401', async () => {
    const resManage = createMockRes();
    await adminManageHandler({ method: 'GET', headers: {}, query: {} }, resManage);
    assert.strictEqual(resManage.statusCode, 401);

    const resUpload = createMockRes();
    await adminUploadHandler(
      {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000' },
        body: { mediaType: 'audio', fileName: 'clip.m4a', fileSize: 1024 },
      },
      resUpload
    );
    assert.strictEqual(resUpload.statusCode, 401);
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
