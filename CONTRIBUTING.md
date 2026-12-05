# Contributing to PlexBrainz

Thanks for your interest in contributing to PlexBrainz.  Whether you are reporting a bug, suggesting a feature, or submitting a pull request, this guide covers how the repository is organized and how to get your changes ready.

## Reporting Bugs and Requesting Features

Before opening a new issue, search existing issues to see if someone has already reported it.

- **Bug reports**: Use the [Bug Report](.github/ISSUE_TEMPLATE/bug_report.yml) template and include your Node.js or Docker setup, steps to reproduce, and any relevant logs.
- **Feature requests**: Use the [Feature Request](.github/ISSUE_TEMPLATE/feature_request.yml) template to describe the use case and expected behavior.

## Branching Workflow

Active development happens on the **`develop`** branch.

- Fork the repository and create your feature or fix branch from `develop`.
- Open pull requests against **`develop`**, not `main`.
- `main` is reserved for tagged releases.  Pushing to `develop` automatically builds and updates the `ghcr.io/connection-refused/plexbrainz:develop` Docker pre-release image.

## Development Setup

### Prerequisites

- **Node.js 22.13+** (PlexBrainz uses built-in `node:sqlite` and `node:test`, so no native C++ build tools or Python are required).
- Git.

### Getting Started

1. Clone your fork and check out `develop`:

   ```bash
   git clone https://github.com/<your-username>/PlexBrainz.git
   cd PlexBrainz
   git checkout develop
   ```

2. Install dependencies:

   ```bash
   npm install
   ```

3. Optionally copy `.env.example` to `.env` if you want default settings preloaded:

   ```bash
   cp .env.example .env
   ```

4. Start the development servers (Express backend on `http://127.0.0.1:3001` and Vite React frontend on `http://localhost:5173`):

   ```bash
   npm run dev
   ```

## Repository Layout

- `shared/`: Shared TypeScript types and API DTOs (`types.ts`).
- `server/`: Express backend, SQLite database repositories (`server/db/`), Plex/ListenBrainz/sync services (`server/services/`), and HTTP/SSE routes (`server/routes/`).
- `client/`: React + Vite frontend (`client/src/components/`, `client/src/api.ts`, `client/src/styles/main.css`).
- `tests/`: Unit and integration tests built with `node:test` using mocked Plex and ListenBrainz HTTP responses.

## Code and Testing Standards

- **TypeScript**: Keep types strict across `shared/`, `server/`, `client/`, and `tests/`.  Avoid `any` unless there is no practical alternative.
- **Tests**: Add or update tests in `tests/` when introducing new behavior or fixing a bug.  Tests run against in-memory or temporary SQLite databases and mocked HTTP clients, so they do not require a live Plex server.
- **No secrets or local data**: Never commit `.env` files, local SQLite databases (`data/`), or `dist/` build artifacts.

### Verification Commands

Run all three checks before opening a pull request:

```bash
# Typecheck server, client, and tests
npm run typecheck

# Run unit and integration tests
npm test

# Build production server and client bundles
npm run build
```

## Pull Request Checklist

- Target the `develop` branch.
- Keep pull requests focused on a single bug fix or feature.
- Confirm `npm run typecheck`, `npm test`, and `npm run build` all pass.
- Summarize what changed, why it changed, and how you tested it in the PR description.
