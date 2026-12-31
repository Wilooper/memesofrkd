'use strict';

/**
 * Automated verification suite for MEMEsofRKD.
 * Verifies:
 *  - JavaScript syntax across all backend and frontend files
 *  - Config validation, input/blob/WebVTT validation, rate limiting, origin checks
 *  - Signed session cookies and admin auth guards
 *  - Mocked end-to-end API handler flows (songs, audio, subtitles, likes, comments, admin endpoints)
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

// Intercept optional third-party modules when running tests before npm install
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

  // 1. Syntax check all JS files
  const jsFiles = collectJsFiles(ROOT);
  await runTest(`Syntax check across ${jsFiles.length} JavaScript files`, () => {
    for (const file of jsFiles) {
      execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    }
  });

  // 2. Verify no emojis exist in HTML/CSS/JS frontend files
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

  // 3. Validation module tests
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

  await runTest('Automatic subtitle filename derivation matches specification', () => {
    assert.strictEqual(
      validation.deriveSubtitleBlobName('recording-final.m4a'),
      'recording-final.vtt'
    );
    assert.strictEqual(validation.deriveSubtitleBlobName('episode.02.mp3'), 'episode.02.vtt');
    assert.strictEqual(validation.deriveSubtitleBlobName('../bad.m4a'), null);
  });

  await runTest('WebVTT validator accepts valid VTT and rejects malformed files', () => {
    const validVtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nWelcome to MEMEsofRKD.\n';
    const bomVtt = '\uFEFFWEBVTT - Intro\n\n00:01.000 --> 00:03.000\nHello.\n';
    const badVtt = '<html><body>Not subtitles</body></html>';

    assert.strictEqual(validation.validateWebVttContent(validVtt).valid, true);
    assert.strictEqual(validation.validateWebVttContent(bomVtt).valid, true);
    assert.strictEqual(validation.validateWebVttContent(badVtt).valid, false);
  });

  await runTest('Comment validation enforces length limits and honeypot spam trap', () => {
    const ok = validation.validateCommentPayload({
      recordingId: 'rec-01',
      displayName: 'Aarav',
      text: 'Really enjoyed the calm pacing of this recording.',
      website: '',
    });
    assert.strictEqual(ok.valid, true);

    const spam = validation.validateCommentPayload({
      recordingId: 'rec-01',
      displayName: 'Bot',
      text: 'Nice track',
      website: 'https://spam.example',
    });
    assert.strictEqual(spam.valid, false);

    const tooManyLinks = validation.validateCommentPayload({
      recordingId: 'rec-01',
      displayName: 'User',
      text: 'Visit https://a.com https://b.com https://c.com',
      website: '',
    });
    assert.strictEqual(tooManyLinks.valid, false);
  });

  // 4. Config validation tests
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

  // 5. Rate limiter tests
  const rateLimit = require('../lib/rateLimit');
  await runTest('Rate limiter enforces request cap and returns Retry-After', () => {
    rateLimit.resetRateLimits();
    const fakeReq = { headers: { 'x-forwarded-for': '203.0.113.10' } };
    assert.strictEqual(
      rateLimit.checkRateLimit(fakeReq, { bucket: 'test', limit: 2, windowMs: 60000 }).allowed,
      true
    );
    assert.strictEqual(
      rateLimit.checkRateLimit(fakeReq, { bucket: 'test', limit: 2, windowMs: 60000 }).allowed,
      true
    );
    const blocked = rateLimit.checkRateLimit(fakeReq, { bucket: 'test', limit: 2, windowMs: 60000 });
    assert.strictEqual(blocked.allowed, false);
    assert.ok(blocked.retryAfterSeconds >= 1);
  });

  // 6. Auth & signed HttpOnly cookie tests
  process.env.AUTH_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.ADMIN_USERNAME = 'admin';
  process.env.ADMIN_PASSWORD_HASH = 'mockhash:SuperSecretPassword123!';
  process.env.APP_BASE_URL = 'http://localhost:3000';
  process.env.NODE_ENV = 'production';

  const auth = require('../lib/auth');
  await runTest('Signed admin session tokens verify cleanly and reject tampering', () => {
    const token = auth.createSessionToken('admin');
    const verified = auth.verifySessionToken(token);
    assert.ok(verified && verified.sub === 'admin');
    assert.strictEqual(auth.verifySessionToken(token + 'tampered'), null);

    const res = createMockRes();
    auth.setSessionCookie(res, token);
    const setCookie = res.getHeader('set-cookie');
    assert.ok(setCookie.includes('HttpOnly'));
    assert.ok(setCookie.includes('SameSite=Strict'));
    assert.ok(setCookie.includes('Secure'));
  });

  // 7. Origin protection tests
  const responses = require('../lib/responses');
  await runTest('Origin check permits same-origin POST and blocks cross-origin POST', () => {
    const okRes = createMockRes();
    const okReq = {
      method: 'POST',
      headers: { origin: 'http://localhost:3000', host: 'localhost:3000' },
    };
    assert.strictEqual(responses.verifyOrigin(okReq, okRes), true);

    const badRes = createMockRes();
    const badReq = {
      method: 'POST',
      headers: { origin: 'https://evil.example', host: 'localhost:3000' },
    };
    assert.strictEqual(responses.verifyOrigin(badReq, badRes), false);
    assert.strictEqual(badRes.statusCode, 403);
  });

  // 8. Mocked API endpoint integration tests
  const store = {
    recordings: [
      {
        recordingId: 'rec-with-sub',
        title: 'Morning Echoes',
        description: 'A calm field recording.',
        audioBlobName: 'morning-echoes.m4a',
        coverBlobName: 'morning-echoes.jpg',
        duration: 185,
        status: 'published',
        subtitleFilename: 'morning-echoes.vtt',
        subtitleAvailable: true,
        createdAt: new Date('2026-12-01T10:00:00Z'),
        updatedAt: new Date('2026-12-01T10:00:00Z'),
      },
      {
        recordingId: 'rec-no-sub',
        title: 'Rain on Tin',
        description: 'Ambient rain.',
        audioBlobName: 'rain-on-tin.mp3',
        coverBlobName: null,
        duration: 120,
        status: 'published',
        subtitleFilename: 'rain-on-tin.vtt',
        subtitleAvailable: false,
        createdAt: new Date('2026-12-02T10:00:00Z'),
        updatedAt: new Date('2026-12-02T10:00:00Z'),
      },
    ],
    likes: [],
    comments: [],
  };

  const mockCollections = {
    recordings: {
      find(filter) {
        const matched = store.recordings.filter((r) =>
          filter && filter.status ? r.status === filter.status : true
        );
        return {
          sort() { return this; },
          project() { return this; },
          async toArray() { return matched.map((x) => ({ ...x })); },
        };
      },
      async findOne(filter) {
        const found = store.recordings.find((r) => {
          if (filter.recordingId && r.recordingId !== filter.recordingId) return false;
          if (filter.status && r.status !== filter.status) return false;
          return true;
        });
        return found ? { ...found } : null;
      },
      async updateOne(filter, update) {
        const target = store.recordings.find((r) => r.recordingId === filter.recordingId);
        if (target && update.$set) Object.assign(target, update.$set);
        return { matchedCount: target ? 1 : 0 };
      },
      async insertOne(doc) {
        if (store.recordings.some((r) => r.recordingId === doc.recordingId)) {
          const err = new Error('Duplicate');
          err.code = 11000;
          throw err;
        }
        store.recordings.push({ ...doc });
      },
      async findOneAndUpdate(filter, update) {
        const target = store.recordings.find((r) => r.recordingId === filter.recordingId);
        if (!target) return null;
        Object.assign(target, update.$set);
        return { ...target };
      },
      async deleteOne(filter) {
        const idx = store.recordings.findIndex((r) => r.recordingId === filter.recordingId);
        if (idx === -1) return { deletedCount: 0 };
        store.recordings.splice(idx, 1);
        return { deletedCount: 1 };
      },
    },
    likes: {
      async countDocuments(filter) {
        return store.likes.filter((l) => l.recordingId === filter.recordingId).length;
      },
      async findOne(filter) {
        return (
          store.likes.find(
            (l) => l.recordingId === filter.recordingId && l.visitorId === filter.visitorId
          ) || null
        );
      },
      async insertOne(doc) {
        if (
          store.likes.some(
            (l) => l.recordingId === doc.recordingId && l.visitorId === doc.visitorId
          )
        ) {
          const err = new Error('Duplicate');
          err.code = 11000;
          throw err;
        }
        store.likes.push({ ...doc });
      },
      async deleteMany(filter) {
        store.likes = store.likes.filter((l) => l.recordingId !== filter.recordingId);
      },
    },
    comments: {
      find(filter) {
        const matched = store.comments.filter((c) => {
          if (filter.recordingId && c.recordingId !== filter.recordingId) return false;
          if (filter.moderationStatus && c.moderationStatus !== filter.moderationStatus) return false;
          return true;
        });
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
      async updateOne(filter, update) {
        const target = store.comments.find((c) => c.commentId === filter.commentId);
        if (target && update.$set) Object.assign(target, update.$set);
        return { matchedCount: target ? 1 : 0 };
      },
      async deleteOne(filter) {
        const idx = store.comments.findIndex((c) => c.commentId === filter.commentId);
        if (idx === -1) return { deletedCount: 0 };
        store.comments.splice(idx, 1);
        return { deletedCount: 1 };
      },
      async deleteMany(filter) {
        store.comments = store.comments.filter((c) => c.recordingId !== filter.recordingId);
      },
    },
  };

  // Inject mock mongodb and azure modules into require cache
  const mongoPath = require.resolve('../lib/mongodb');
  require.cache[mongoPath] = {
    id: mongoPath,
    filename: mongoPath,
    loaded: true,
    exports: { getCollections: async () => mockCollections },
  };

  const azureBlobs = {
    'audio:morning-echoes.m4a': true,
    'covers:morning-echoes.jpg': true,
    'subtitles:morning-echoes.vtt': 'WEBVTT\n\n00:00:00.500 --> 00:00:03.000\nMorning light.\n',
    'audio:rain-on-tin.mp3': true,
  };

  const azurePath = require.resolve('../lib/azure');
  require.cache[azurePath] = {
    id: azurePath,
    filename: azurePath,
    loaded: true,
    exports: {
      async blobExists(container, name) {
        return Boolean(azureBlobs[`${container}:${name}`]);
      },
      async generateReadSasUrl(container, name) {
        if (!azureBlobs[`${container}:${name}`]) {
          const err = new Error('Not found');
          err.code = 'BLOB_NOT_FOUND';
          throw err;
        }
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
      async downloadSmallTextBlob(container, name) {
        return azureBlobs[`${container}:${name}`];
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

  await runTest('GET /api/songs returns published recordings with cover SAS URL', async () => {
    const res = createMockRes();
    await songsHandler({ method: 'GET', headers: {}, query: {} }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.recordings.length, 2);
    assert.ok(res.body.recordings[0].coverUrl.includes('sp=r'));
  });

  await runTest('GET /api/audio returns read-only SAS URL for valid recording', async () => {
    const res = createMockRes();
    await audioHandler({ method: 'GET', headers: {}, query: { id: 'rec-with-sub' } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.ok(res.body.url.includes('morning-echoes.m4a'));
    assert.ok(res.body.url.includes('sp=r'));
  });

  await runTest('GET /api/subtitles detects valid .vtt and handles missing .vtt gracefully', async () => {
    const resFound = createMockRes();
    await subtitlesHandler({ method: 'GET', headers: {}, query: { id: 'rec-with-sub' } }, resFound);
    assert.strictEqual(resFound.statusCode, 200);
    assert.strictEqual(resFound.body.subtitleAvailable, true);
    assert.strictEqual(resFound.body.subtitleFilename, 'morning-echoes.vtt');
    assert.ok(resFound.body.url.includes('sp=r'));

    const resMissing = createMockRes();
    await subtitlesHandler({ method: 'GET', headers: {}, query: { id: 'rec-no-sub' } }, resMissing);
    assert.strictEqual(resMissing.statusCode, 200);
    assert.strictEqual(resMissing.body.subtitleAvailable, false);
    assert.strictEqual(resMissing.body.url, null);
  });

  await runTest('POST /api/likes records unique like and prevents duplicate submission', async () => {
    const baseReq = {
      method: 'POST',
      headers: { origin: 'http://localhost:3000', host: 'localhost:3000' },
      body: { recordingId: 'rec-with-sub', visitorId: 'vis_1234567890abcdef' },
    };

    const res1 = createMockRes();
    await likesHandler(baseReq, res1);
    assert.strictEqual(res1.statusCode, 201);
    assert.strictEqual(res1.body.count, 1);
    assert.strictEqual(res1.body.alreadyLiked, false);

    const res2 = createMockRes();
    await likesHandler(baseReq, res2);
    assert.strictEqual(res2.statusCode, 200);
    assert.strictEqual(res2.body.count, 1);
    assert.strictEqual(res2.body.alreadyLiked, true);
  });

  await runTest('POST & GET /api/comments validates and returns approved comments', async () => {
    const postRes = createMockRes();
    await commentsHandler(
      {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', host: 'localhost:3000' },
        body: {
          recordingId: 'rec-with-sub',
          displayName: 'Meera',
          text: 'Loved the clarity on this track.',
          website: '',
        },
      },
      postRes
    );
    assert.strictEqual(postRes.statusCode, 201);

    const getRes = createMockRes();
    await commentsHandler({ method: 'GET', headers: {}, query: { id: 'rec-with-sub' } }, getRes);
    assert.strictEqual(getRes.statusCode, 200);
    assert.strictEqual(getRes.body.comments.length, 1);
    assert.strictEqual(getRes.body.comments[0].displayName, 'Meera');
  });

  await runTest('Unauthenticated requests to admin endpoints are rejected with 401', async () => {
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

  await runTest('Authenticated admin can request restricted upload SAS and create recording', async () => {
    const cookie = `${auth.SESSION_COOKIE_NAME}=${encodeURIComponent(auth.createSessionToken('admin'))}`;

    const uploadRes = createMockRes();
    await adminUploadHandler(
      {
        method: 'POST',
        headers: {
          origin: 'http://localhost:3000',
          host: 'localhost:3000',
          cookie,
        },
        body: { mediaType: 'audio', fileName: 'Episode Final.m4a', fileSize: 5 * 1024 * 1024 },
      },
      uploadRes
    );
    assert.strictEqual(uploadRes.statusCode, 200);
    assert.strictEqual(uploadRes.body.blobName, 'episode-final.m4a');
    assert.ok(uploadRes.body.uploadUrl.includes('sp=cw'));

    const createRes = createMockRes();
    await adminManageHandler(
      {
        method: 'POST',
        headers: {
          origin: 'http://localhost:3000',
          host: 'localhost:3000',
          cookie,
        },
        query: {},
        body: {
          title: 'Evening Sketch',
          description: 'Recorded live.',
          audioBlobName: 'episode-final.m4a',
          duration: 210,
          status: 'draft',
        },
      },
      createRes
    );
    assert.strictEqual(createRes.statusCode, 201);
    assert.strictEqual(createRes.body.recording.title, 'Evening Sketch');
    assert.strictEqual(createRes.body.recording.subtitleFilename, 'episode-final.vtt');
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
