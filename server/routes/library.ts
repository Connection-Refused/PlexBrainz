import { Router } from 'express';
import type { SettingsRepo } from '../db/settingsRepo.js';
import type { TrackRepo } from '../db/trackRepo.js';
import type { PlexClient } from '../services/plexClient.js';
import type { LibrarySyncService } from '../services/librarySync.js';

export function createLibraryRouter(deps: {
  settingsRepo: SettingsRepo;
  trackRepo: TrackRepo;
  plexClient: PlexClient;
  librarySync: LibrarySyncService;
}): Router {
  const router = Router();

  router.get('/status', (_req, res) => {
    res.json({ status: deps.librarySync.getStatus() });
  });

  router.get('/filters', (_req, res) => {
    res.json({ filters: deps.trackRepo.getFilterOptions() });
  });

  router.get('/tracks', (req, res) => {
    const query = typeof req.query.q === 'string' ? req.query.q : '';
    const limitRaw = Number(req.query.limit ?? 30);
    const offsetRaw = Number(req.query.offset ?? 0);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, Math.floor(limitRaw)), 100) : 30;
    const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;

    const result = deps.trackRepo.searchTracks(query, limit, offset);
    res.json({
      tracks: result.tracks,
      total: result.total,
      limit,
      offset,
    });
  });

  router.post('/sync', async (_req, res) => {
    try {
      const run = await deps.librarySync.syncNow();
      res.json({
        run,
        status: deps.librarySync.getStatus(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const statusCode = message.includes('Configure Plex Server URL') ? 400 : 502;
      res.status(statusCode).json({
        error: message,
        status: deps.librarySync.getStatus(),
      });
    }
  });

  router.get('/art/:ratingKey', async (req, res) => {
    const ratingKey = String(req.params.ratingKey ?? '').trim();
    if (!ratingKey) {
      res.status(400).json({ error: 'Missing ratingKey.' });
      return;
    }

    const track = deps.trackRepo.getByRatingKey(ratingKey);
    if (!track?.thumb) {
      res.status(404).end();
      return;
    }

    const settings = deps.settingsRepo.getSettings();
    if (!settings.plexUrl || !settings.plexToken) {
      res.status(404).end();
      return;
    }

    try {
      const art = await deps.plexClient.fetchArtwork(
        settings.plexUrl,
        settings.plexToken,
        track.thumb,
      );
      res.setHeader('Content-Type', art.contentType);
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.send(art.buffer);
    } catch {
      res.status(404).end();
    }
  });

  return router;
}
