<p align="center">
  <img src="client/public/logo.svg" alt="PlexBrainz logo" width="84" height="84" />
</p>

# PlexBrainz

**PlexBrainz** is a self-hosted music playlist builder for [Plex Media Server](https://www.plex.tv/) that builds cohesive playlists using a **sequential ListenBrainz chaining algorithm** against a local SQLite mirror of your Plex music library.

## Why PlexBrainz?

- **No Plex Pass or Sonic Analysis required**: Unlike tools that depend on Plex's native Sonic Analysis vectors, PlexBrainz uses ListenBrainz Labs' free `similar-recordings` endpoint to discover track relationships.
- **No external API keys or LLMs required**: Works out of the box with just your Plex URL and `X-Plex-Token`. ListenBrainz Labs lookups are unauthenticated, and no OpenAI, Gemini, or local LLM backend is needed.
- **On-demand sequential chaining from any seed**: Instead of only mirroring static, pre-generated playlists (like ListenBrainz Weekly Jams), PlexBrainz walks track-to-track from any song in your library so every transition is grounded in the previous track.
- **Library-first matching and local drafts**: Searches run against a local SQLite (`node:sqlite` + FTS5) cache of your Plex library with tiered MBID and normalized artist/title matching, so every track is one you already own. You can review, reorder, add, or remove tracks locally before pushing to Plex.

## How It Works

1. **Local SQLite Plex Library Cache**: PlexBrainz caches your Plex music library (`GET /library/sections` and `GET /library/sections/{id}/all?type=10&includeGuids=1`) in a local SQLite database (`node:sqlite` + FTS5 full-text search) on a configurable automatic schedule or on demand via **Sync Now**. When Plex has MusicBrainz Recording IDs (`mbid://`) in its track GUIDs, they are cached automatically.
2. **Sequential ListenBrainz Chaining**:
   - Pick any seed track from your cached Plex library and set your target track limit.
   - If the seed track does not yet have a cached MusicBrainz Recording MBID, PlexBrainz resolves it via ListenBrainz Labs (`POST /recording-search/json`) and caches the MBID locally in SQLite.
   - PlexBrainz calls ListenBrainz Labs `similar-recordings` (`POST /similar-recordings/json`) for the current seed track's MBID.
   - It walks down the ordered list of similar recordings until it finds one that exists in your local Plex library database (matching by MBID first, then falling back to normalized artist/title matching that handles diacritics, punctuation, leading `"The "`, and remaster/deluxe edition tags cleanly) and is not already in the playlist.
   - That newly added track becomes the **next seed track**, repeating sequentially until your playlist reaches the target limit or no further local matches exist.
3. **Local Drafts & One-Click Plex Sync**:
   - Playlists are stored locally in SQLite while chaining and editing (rename, reorder, add, or remove tracks).
   - When ready, click **Sync to Plex** to create or update the playlist directly on your Plex server (`POST /playlists` + chunked `PUT /playlists/{id}/items` for large playlists).

## Prerequisites

- **Node.js 22.13+** (tested on Node.js 26; uses built-in `node:sqlite` and `node:test` — no native C++ compiler or Python required).
- A **Plex Media Server** URL and `X-Plex-Token`.
- **No external API key required** — ListenBrainz Labs similarity and recording lookup endpoints are free and unauthenticated.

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
| `DB_PATH` | `./data/plexbrainz.db` | Local SQLite database path |
| `PLEX_URL` | `http://127.0.0.1:32400` | Plex Media Server base URL |
| `PLEX_TOKEN` | _(empty)_ | Your `X-Plex-Token` |
| `PLEX_SECTION_IDS` | _(empty = all music libraries)_ | Comma-separated Plex music section IDs |
| `SYNC_INTERVAL_MINUTES` | `60` | Background library sync interval (`0` disables auto-sync) |

### 3. Run in Development

Starts the Express backend (`http://127.0.0.1:3001`) and Vite React dev server (`http://localhost:5173`) concurrently:

```bash
npm run dev
```

Open `http://localhost:5173`, click **Settings** to configure Plex (and test your Plex connection), click **Sync Now** to cache your Plex music library, and build your first playlist!

### 4. Production Build & Run

```bash
npm run build
npm start
```

The production server serves both the API and the compiled frontend bundle from `http://127.0.0.1:3001`.

### 5. Docker Deployment

PlexBrainz includes a multi-stage [Dockerfile](Dockerfile) and [compose.yaml](compose.yaml) that run as the non-root `node` user (`UID 1000`) and persist the SQLite database in `/app/data`. Prebuilt multi-arch (`linux/amd64`, `linux/arm64`) images are published to GitHub Container Registry on every release.

Save the following as `compose.yaml` and run `docker compose up -d`:

```yaml
services:
  plexbrainz:
    image: ghcr.io/connection-refused/plexbrainz:latest
    container_name: plexbrainz
    restart: unless-stopped
    ports:
      - "3001:3001"
    environment:
      PORT: "3001"
      HOST: "0.0.0.0"
      DB_PATH: /app/data/plexbrainz.db
      PLEX_URL: http://192.168.1.10:32400
      PLEX_TOKEN: your_plex_token
      PLEX_SECTION_IDS: ""
      SYNC_INTERVAL_MINUTES: "60"
    volumes:
      - ./data:/app/data
    security_opt:
      - no-new-privileges:true
```

Or pull and run directly with Docker:

```bash
docker pull ghcr.io/connection-refused/plexbrainz:latest
docker run -d \
  --name plexbrainz \
  --restart unless-stopped \
  -p 3001:3001 \
  -v ./data:/app/data \
  -e PLEX_URL="http://192.168.1.10:32400" \
  -e PLEX_TOKEN="your_plex_token" \
  ghcr.io/connection-refused/plexbrainz:latest
```

> **Note on bind mounts & security**: Ensure the host `./data` directory is writable by `UID 1000` (`node`). Because the container binds to `0.0.0.0:3001` and PlexBrainz does not include built-in user authentication, keep it on a trusted LAN/VPN or behind an authenticated reverse proxy rather than exposing port `3001` directly to the internet.

## Verification Commands

```bash
# Typecheck server, client, and tests
npm run typecheck

# Run unit & integration test suite (node:test with mocked Plex & ListenBrainz HTTP)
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
│   │   ├── listenbrainzClient.ts # ListenBrainz Labs MBID lookup & similar-recordings client
│   │   ├── librarySync.ts       # Library snapshot sync + configurable interval scheduler
│   │   ├── playlistChain.ts     # Sequential ListenBrainz chaining engine + progress events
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

## License

Licensed under the [MIT License](LICENSE).

