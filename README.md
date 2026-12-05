# Plex.FM

**Plex.FM** is a self-hosted music playlist builder for [Plex Media Server](https://www.plex.tv/) that builds cohesive playlists using a **sequential Last.fm chaining algorithm** against a local SQLite mirror of your Plex music library.

## How It Works

1. **Local SQLite Plex Library Cache**: Plex.FM caches your Plex music library (`GET /library/sections` and `GET /library/sections/{id}/all?type=10`) in a local SQLite database (`node:sqlite` + FTS5 full-text search) on a configurable automatic schedule or on demand via **Sync Now**. This minimizes calls to your Plex server and makes seed searching and track matching instant.
2. **Sequential Last.fm Chaining**:
   - Pick any seed track from your cached Plex library and set your target track limit.
   - Plex.FM calls Last.fm's `track.getSimilar` (`autocorrect=1`, `format=json`) for the current seed track.
   - It walks down the ordered list of similar songs until it finds one that exists in your local Plex library database (handling diacritics, punctuation, leading `"The "`, and remaster/deluxe edition tags cleanly) and is not already in the playlist.
   - That newly added track becomes the **next seed track**, repeating sequentially until your playlist reaches the target limit or no further local matches exist.
3. **Local Drafts & One-Click Plex Sync**:
   - Playlists are stored locally in SQLite while chaining and editing (rename, reorder, add, or remove tracks).
   - When ready, click **Sync to Plex** to create or update the playlist directly on your Plex server (`POST /playlists` + chunked `PUT /playlists/{id}/items` for large playlists).

## Prerequisites

- **Node.js 22.13+** (tested on Node.js 26; uses built-in `node:sqlite` and `node:test` — no native C++ compiler or Python required).
- A **Plex Media Server** URL and `X-Plex-Token`.
- A free **[Last.fm API key](https://www.last.fm/api/account/create)**.

## Quick Start

### 1. Install Dependencies

```bash
npm install
```

### 2. Configure Environment Defaults (Optional)

Copy `.env.example` to `.env` if you want default values preloaded (all settings can also be entered and persisted through the in-app **Settings** dialog):

```bash
cp .env.example .env
```

Environment variables:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3001` | Backend HTTP port |
| `HOST` | `127.0.0.1` | Bind interface |
| `DB_PATH` | `./data/plexfm.db` | Local SQLite database path |
| `PLEX_URL` | `http://127.0.0.1:32400` | Plex Media Server base URL |
| `PLEX_TOKEN` | _(empty)_ | Your `X-Plex-Token` |
| `PLEX_SECTION_IDS` | _(empty = all music libraries)_ | Comma-separated Plex music section IDs |
| `LASTFM_API_KEY` | _(empty)_ | Last.fm API key |
| `SYNC_INTERVAL_MINUTES` | `60` | Background library sync interval (`0` disables auto-sync) |

### 3. Run in Development

Starts the Express backend (`http://127.0.0.1:3001`) and Vite React dev server (`http://localhost:5173`) concurrently:

```bash
npm run dev
```

Open `http://localhost:5173`, click **Settings** to configure Plex & Last.fm (and test your Plex connection), click **Sync Now** to cache your Plex music library, and build your first playlist!

### 4. Production Build & Run

```bash
npm run build
npm start
```

The production server serves both the API and the compiled frontend bundle from `http://127.0.0.1:3001`.

### 5. Docker Deployment

Plex.FM includes a multi-stage [Dockerfile](Dockerfile) and [compose.yaml](compose.yaml) that run as the non-root `node` user (`UID 1000`) and persist the SQLite database in `/app/data`. Prebuilt multi-arch (`linux/amd64`, `linux/arm64`) images are published to GitHub Container Registry on every release.

Save the following as `compose.yaml` and run `docker compose up -d`:

```yaml
services:
  plexfm:
    image: ghcr.io/connection-refused/plex.fm:latest
    container_name: plex-fm
    restart: unless-stopped
    ports:
      - "3001:3001"
    environment:
      PORT: "3001"
      HOST: "0.0.0.0"
      DB_PATH: /app/data/plexfm.db
      PLEX_URL: http://192.168.1.10:32400
      PLEX_TOKEN: your_plex_token
      PLEX_SECTION_IDS: ""
      LASTFM_API_KEY: your_lastfm_api_key
      SYNC_INTERVAL_MINUTES: "60"
    volumes:
      - ./data:/app/data
    security_opt:
      - no-new-privileges:true
```

Or pull and run directly with Docker:

```bash
docker pull ghcr.io/connection-refused/plex.fm:latest
docker run -d \
  --name plex-fm \
  --restart unless-stopped \
  -p 3001:3001 \
  -v ./data:/app/data \
  -e PLEX_URL="http://192.168.1.10:32400" \
  -e PLEX_TOKEN="your_plex_token" \
  -e LASTFM_API_KEY="your_lastfm_api_key" \
  ghcr.io/connection-refused/plex.fm:latest
```

> **Note on bind mounts & security**: Ensure the host `./data` directory is writable by `UID 1000` (`node`). Because the container binds to `0.0.0.0:3001` and Plex.FM does not include built-in user authentication, keep it on a trusted LAN/VPN or behind an authenticated reverse proxy rather than exposing port `3001` directly to the internet.

## Verification Commands

```bash
# Typecheck server, client, and tests
npm run typecheck

# Run unit & integration test suite (node:test with mocked Plex & Last.fm HTTP)
npm test

# Build production server and client bundles
npm run build
```

## Project Architecture

```text
├── shared/
│   └── types.ts                 # Shared domain types & API DTOs
├── server/
│   ├── index.ts                 # Server entrypoint + graceful shutdown
│   ├── app.ts                   # Express app factory (DI-friendly for tests)
│   ├── config.ts                # Env defaults & URL/settings validation
│   ├── db/
│   │   ├── database.ts          # node:sqlite DatabaseSync + WAL + FTS5 schema
│   │   ├── settingsRepo.ts      # Persisted settings + env fallbacks
│   │   ├── trackRepo.ts         # Local Plex music cache, FTS5 search & tiered matching
│   │   └── playlistRepo.ts      # Local playlist & ordered track persistence
│   ├── services/
│   │   ├── normalize.ts         # Track & artist normalization & canonical dedup keys
│   │   ├── plexClient.ts        # Plex REST API client (sections, tracks, art, playlists)
│   │   ├── lastfmClient.ts      # Last.fm track.getSimilar client + retry handling
│   │   ├── librarySync.ts       # Library snapshot sync + configurable interval scheduler
│   │   ├── playlistChain.ts     # Sequential Last.fm chaining engine + progress events
│   │   └── playlistSync.ts      # Chunked Plex playlist create/update sync
│   └── routes/
│       ├── settings.ts          # Settings CRUD + Plex connection/section discovery
│       ├── library.ts           # Cached library search, sync trigger & artwork proxy
│       └── playlists.ts         # Playlist CRUD, SSE/JSON chaining & Plex sync
├── client/
│   ├── index.html               # Dark color-scheme metadata & app root
│   └── src/
│       ├── App.tsx              # App shell, live SSE streaming & state coordination
│       ├── api.ts               # Typed API + SSE client
│       ├── styles/main.css      # Plex charcoal/gold theme + Modern Web Guidance CSS
│       └── components/          # Header, Sidebar, SeedSearch, ChainProgress, PlaylistEditor, SettingsDialog
└── tests/
    ├── normalize.test.ts        # Normalization & tiered track matching tests
    ├── playlistChain.test.ts    # Sequential chaining, dedup, dead-end & abort tests
    ├── databaseAndSync.test.ts  # SQLite library caching, pruning & scheduler tests
    ├── playlistSync.test.ts     # Plex playlist creation, chunking & 404 recovery tests
    └── api.integration.test.ts  # End-to-end Express HTTP + SSE integration tests
```
