# MEMEsofRKD — Vanilla JavaScript Audio Player on Vercel

A lightweight, editorial audio-listening website built with plain HTML5, CSS3, Vanilla JavaScript, Vercel Serverless Functions, MongoDB Atlas, and private Azure Blob Storage.

## Features

- **Editorial Listening Room (`index.html`)**: Minimal light aesthetic with Manrope typography, responsive mobile/tablet/desktop layout, loading/empty/error states, and zero emojis.
- **Native HTML5 Audio Streaming**: Streams directly from private Azure Blob Storage using short-lived, read-only SAS URLs, preserving native HTTP Range requests and seeking without proxying media through Vercel Functions.
- **Automatic WebVTT Subtitle Detection**: Automatically derives `<audio-stem>.vtt` from each recording's audio filename, validates the WebVTT file in Azure, attaches a `<track>` element, and hides subtitle controls cleanly when unavailable.
- **Likes & Moderated Comments**: Duplicate-safe anonymous likes and validated, spam-filtered listener comments stored in MongoDB Atlas.
- **Administrator Console (`/admin`)**: Bcrypt-authenticated session via `HttpOnly` signed cookies, direct browser-to-Azure uploads via restricted single-blob SAS URLs, metadata CRUD, publish/unpublish toggles, subtitle status refresh, audio preview, and comment moderation.

## Project Structure

```text
memesofRKD/
├── index.html
├── admin.html
├── package.json
├── vercel.json
├── .env.example
├── .gitignore
├── scripts/
│   └── hash-password.js
├── css/
│   └── style.css
├── js/
│   ├── api.js
│   ├── ui.js
│   ├── player.js
│   ├── app.js
│   └── admin.js
├── api/
│   ├── songs.js
│   ├── audio.js
│   ├── subtitles.js
│   ├── likes.js
│   ├── comments.js
│   └── admin/
│       ├── login.js
│       ├── logout.js
│       ├── session.js
│       ├── upload.js
│       └── manage.js
├── lib/
│   ├── config.js
│   ├── mongodb.js
│   ├── azure.js
│   ├── auth.js
│   ├── validation.js
│   ├── rateLimit.js
│   └── responses.js
└── tests/
    └── run-tests.js
```

## 1. Prerequisites & Service Setup

### MongoDB Atlas
1. Create a free or dedicated cluster in MongoDB Atlas.
2. Create a database user with read/write access to the `audio_player` database (or your chosen `MONGODB_DATABASE` name).
3. Allow network access for your local machine and Vercel serverless IPs (`0.0.0.0/0` for Vercel serverless functions).
4. Copy the connection string into `MONGODB_URI`.
5. Indexes for `recordings`, `likes`, and `comments` are created automatically on first connection.

### Azure Blob Storage
1. Create a Storage Account in Azure.
2. Create three **private** (Anonymous access level: Private) blob containers:
   - `audio`
   - `covers`
   - `subtitles`
3. **Configure Blob Service CORS** (required for direct browser uploads from `/admin` and WebVTT `<track crossorigin="anonymous">` playback):
   - Allowed origins: `http://localhost:3000` and your production domain (e.g. `https://memesof-rkd.vercel.app`)
   - Allowed methods: `GET`, `HEAD`, `PUT`, `OPTIONS`
   - Allowed headers: `content-type`, `x-ms-blob-type`, `x-ms-version`, `range`
   - Exposed headers: `content-length`, `content-range`, `accept-ranges`, `etag`
   - Max age: `3600`
4. Copy the Storage Account name into `AZURE_STORAGE_ACCOUNT_NAME` and the connection string into `AZURE_STORAGE_CONNECTION_STRING`.

### Administrator Credentials
1. Install dependencies:
   ```bash
   npm install
   ```
2. Generate a strong `AUTH_SECRET` (at least 32 random characters):
   ```bash
   node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
   ```
3. Generate a bcrypt hash for `ADMIN_PASSWORD_HASH`:
   ```bash
   npm run hash-password -- "your-strong-admin-password"
   ```

## 2. Local Development

1. Copy `.env.example` to `.env.local` and fill in every required value:
   ```bash
   cp .env.example .env.local
   ```
2. Install dependencies and start the local Vercel dev server:
   ```bash
   npm install
   npm run dev
   ```
3. Open `http://localhost:3000` for the listening page and `http://localhost:3000/admin` for the administrator console.
4. Run the automated verification suite:
   ```bash
   npm test
   ```

## 3. Deploying to Vercel

### Option A: Vercel CLI
1. Install and authenticate with the Vercel CLI:
   ```bash
   npm install -g vercel
   vercel login
   ```
2. Link and deploy a preview build:
   ```bash
   vercel
   ```
3. Add all environment variables from `.env.example` in the Vercel Project Settings (**Settings -> Environment Variables**), setting `NODE_ENV=production` and `APP_BASE_URL=https://<your-domain>`.
4. Deploy to production:
   ```bash
   vercel --prod
   ```

### Option B: GitHub Integration
1. Push this repository to GitHub (confirm `.env` and `.env.local` are ignored by `.gitignore`).
2. Import the repository in the Vercel Dashboard.
3. Leave **Framework Preset** as **Other**, **Build Command** empty, and **Output Directory** empty (no frontend build step is needed).
4. Configure all environment variables in **Settings -> Environment Variables** and trigger a deployment.

## Media Naming Convention

Place matching filenames in your private containers:
- `audio/recording-final.m4a`
- `covers/recording-final.jpg`
- `subtitles/recording-final.vtt`

When `recording-final.m4a` is loaded, `/api/subtitles` automatically checks for `recording-final.vtt` in `AZURE_SUBTITLES_CONTAINER`, validates its `WEBVTT` header, and attaches a temporary read-only SAS URL when valid.
# memesofrkd
