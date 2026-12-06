import { Router } from 'express';
import type { TrackRepo } from '../db/trackRepo.js';
import type { PlaylistRepo } from '../db/playlistRepo.js';
import type { PlaylistChainService } from '../services/playlistChain.js';
import { PlaylistSyncError, type PlaylistSyncService } from '../services/playlistSync.js';
import { PlexClientError } from '../services/plexClient.js';
import type { ContinueChainRequest, GeneratePlaylistRequest } from '../../shared/types.js';

function parseIdParam(raw: unknown): number | null {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

export function createPlaylistsRouter(deps: {
  trackRepo: TrackRepo;
  playlistRepo: PlaylistRepo;
  playlistChain: PlaylistChainService;
  playlistSync: PlaylistSyncService;
}): Router {
  const router = Router();

  router.get('/', (_req, res) => {
    res.json({ playlists: deps.playlistRepo.listPlaylists() });
  });

  router.get('/plex', async (_req, res) => {
    try {
      const playlists = await deps.playlistSync.listPlexPlaylists();
      res.json({ playlists });
    } catch (err) {
      if (err instanceof PlaylistSyncError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof PlexClientError) {
        res.status(err.statusCode && err.statusCode >= 400 ? 502 : 502).json({ error: err.message });
        return;
      }
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/import', async (req, res) => {
    const plexPlaylistId =
      typeof req.body?.plexPlaylistId === 'string' ? req.body.plexPlaylistId.trim() : '';
    if (!plexPlaylistId) {
      res.status(400).json({ error: 'plexPlaylistId is required.' });
      return;
    }
    try {
      const result = await deps.playlistSync.importPlexPlaylist(plexPlaylistId);
      res.status(201).json(result);
    } catch (err) {
      if (err instanceof PlaylistSyncError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof PlexClientError) {
        res.status(err.statusCode === 404 ? 404 : 502).json({ error: err.message });
        return;
      }
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/import-batch', async (req, res) => {
    const rawIds = req.body?.plexPlaylistIds;
    if (!Array.isArray(rawIds) || !rawIds.every((id) => typeof id === 'string')) {
      res.status(400).json({ error: 'plexPlaylistIds must be an array of playlist ID strings.' });
      return;
    }
    const plexPlaylistIds = rawIds.map((id) => id.trim()).filter(Boolean);
    if (plexPlaylistIds.length === 0) {
      res.status(400).json({ error: 'Select at least one Plex playlist to import.' });
      return;
    }
    try {
      const result = await deps.playlistSync.importPlexPlaylists(plexPlaylistIds);
      const status = result.imported.length > 0 ? 201 : 400;
      res.status(status).json(result);
    } catch (err) {
      if (err instanceof PlaylistSyncError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof PlexClientError) {
        res.status(502).json({ error: err.message });
        return;
      }
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/:id', (req, res) => {
    const id = parseIdParam(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Invalid playlist ID.' });
      return;
    }
    const playlist = deps.playlistRepo.getPlaylist(id);
    if (!playlist) {
      res.status(404).json({ error: `Playlist #${id} not found.` });
      return;
    }
    res.json({ playlist });
  });

  router.post('/generate', async (req, res) => {
    const body = (req.body ?? {}) as Partial<GeneratePlaylistRequest>;
    const seedRatingKey = typeof body.seedRatingKey === 'string' ? body.seedRatingKey.trim() : '';
    const limit = Number(body.limit);
    const name = typeof body.name === 'string' ? body.name.trim() : undefined;

    if (!seedRatingKey) {
      res.status(400).json({ error: 'seedRatingKey is required.' });
      return;
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      res.status(400).json({ error: 'limit must be an integer between 1 and 200.' });
      return;
    }

    const wantsStream =
      req.query.stream === '1' ||
      (typeof req.headers.accept === 'string' && req.headers.accept.includes('text/event-stream'));

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    if (wantsStream) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      const writeEvent = (eventName: string, payload: unknown) => {
        if (!res.writableEnded) {
          res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
        }
      };

      try {
        const result = await deps.playlistChain.generatePlaylist({
          seedRatingKey,
          limit,
          name,
          signal: abortController.signal,
          onEvent: (event) => writeEvent('progress', event),
        });
        writeEvent('done', result);
      } catch (err) {
        writeEvent('error', {
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (!res.writableEnded) {
          res.end();
        }
      }
      return;
    }

    try {
      const result = await deps.playlistChain.generatePlaylist({
        seedRatingKey,
        limit,
        name,
        signal: abortController.signal,
      });
      res.status(201).json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status =
        message.includes('not found') ||
        message.includes('not configured') ||
        message.includes('must be an integer')
          ? 400
          : 502;
      res.status(status).json({ error: message });
    }
  });

  router.post('/:id/continue', async (req, res) => {
    const id = parseIdParam(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Invalid playlist ID.' });
      return;
    }

    const body = (req.body ?? {}) as Partial<ContinueChainRequest>;
    const additionalTracks =
      body.additionalTracks !== undefined ? Number(body.additionalTracks) : undefined;
    const targetLimit = body.targetLimit !== undefined ? Number(body.targetLimit) : undefined;
    const seedRatingKey =
      typeof body.seedRatingKey === 'string' && body.seedRatingKey.trim()
        ? body.seedRatingKey.trim()
        : undefined;
    const fallbackToEarlierTracks = Boolean(body.fallbackToEarlierTracks);

    if (additionalTracks === undefined && targetLimit === undefined) {
      res.status(400).json({ error: 'Either additionalTracks or targetLimit is required.' });
      return;
    }
    if (
      additionalTracks !== undefined &&
      (!Number.isInteger(additionalTracks) || additionalTracks < 1 || additionalTracks > 200)
    ) {
      res.status(400).json({ error: 'additionalTracks must be an integer between 1 and 200.' });
      return;
    }
    if (
      targetLimit !== undefined &&
      (!Number.isInteger(targetLimit) || targetLimit < 1 || targetLimit > 200)
    ) {
      res.status(400).json({ error: 'targetLimit must be an integer between 1 and 200.' });
      return;
    }

    const wantsStream =
      req.query.stream === '1' ||
      (typeof req.headers.accept === 'string' && req.headers.accept.includes('text/event-stream'));

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    if (wantsStream) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      const writeEvent = (eventName: string, payload: unknown) => {
        if (!res.writableEnded) {
          res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
        }
      };

      try {
        const result = await deps.playlistChain.continuePlaylist({
          playlistId: id,
          additionalTracks,
          targetLimit,
          seedRatingKey,
          fallbackToEarlierTracks,
          signal: abortController.signal,
          onEvent: (event) => writeEvent('progress', event),
        });
        writeEvent('done', result);
      } catch (err) {
        writeEvent('error', {
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (!res.writableEnded) {
          res.end();
        }
      }
      return;
    }

    try {
      const result = await deps.playlistChain.continuePlaylist({
        playlistId: id,
        additionalTracks,
        targetLimit,
        seedRatingKey,
        fallbackToEarlierTracks,
        signal: abortController.signal,
      });
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = message.includes('not found')
        ? 404
        : message.includes('no tracks') ||
            message.includes('already has') ||
            message.includes('must be') ||
            message.includes('cannot exceed') ||
            message.includes('required')
          ? 400
          : 502;
      res.status(status).json({ error: message });
    }
  });

  router.patch('/:id', (req, res) => {
    const id = parseIdParam(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Invalid playlist ID.' });
      return;
    }
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name || name.length > 200) {
      res.status(400).json({ error: 'Playlist name must be between 1 and 200 characters.' });
      return;
    }
    const updated = deps.playlistRepo.updatePlaylist(id, { name });
    if (!updated) {
      res.status(404).json({ error: `Playlist #${id} not found.` });
      return;
    }
    res.json({ playlist: deps.playlistRepo.getPlaylist(id) });
  });

  router.delete('/:id', async (req, res) => {
    const id = parseIdParam(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Invalid playlist ID.' });
      return;
    }
    const deleteFromPlex =
      req.query.deleteFromPlex === '1' ||
      req.query.deleteFromPlex === 'true' ||
      req.body?.deleteFromPlex === true;

    try {
      const result = await deps.playlistSync.deletePlaylist(id, { deleteFromPlex });
      res.json(result);
    } catch (err) {
      if (err instanceof PlaylistSyncError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof PlexClientError) {
        res.status(502).json({ error: err.message });
        return;
      }
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/:id/tracks', (req, res) => {
    const id = parseIdParam(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Invalid playlist ID.' });
      return;
    }
    const playlist = deps.playlistRepo.getPlaylist(id);
    if (!playlist) {
      res.status(404).json({ error: `Playlist #${id} not found.` });
      return;
    }

    const ratingKey = typeof req.body?.ratingKey === 'string' ? req.body.ratingKey.trim() : '';
    if (!ratingKey) {
      res.status(400).json({ error: 'ratingKey is required.' });
      return;
    }

    if (playlist.tracks.some((t) => t.ratingKey === ratingKey)) {
      res.status(409).json({ error: 'That track is already in this playlist.' });
      return;
    }

    const libTrack = deps.trackRepo.getByRatingKey(ratingKey);
    if (!libTrack) {
      res.status(404).json({ error: 'Track not found in local Plex library.' });
      return;
    }

    const track = deps.playlistRepo.addLibraryTrack(id, libTrack);
    res.status(201).json({
      track,
      playlist: deps.playlistRepo.getPlaylist(id),
    });
  });

  router.delete('/:id/tracks/:trackId', (req, res) => {
    const id = parseIdParam(req.params.id);
    const trackId = parseIdParam(req.params.trackId);
    if (!id || !trackId) {
      res.status(400).json({ error: 'Invalid playlist or track ID.' });
      return;
    }
    const updated = deps.playlistRepo.removeTrackById(id, trackId);
    if (!updated) {
      res.status(404).json({ error: 'Playlist track not found.' });
      return;
    }
    res.json({ playlist: updated });
  });

  router.put('/:id/reorder', (req, res) => {
    const id = parseIdParam(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Invalid playlist ID.' });
      return;
    }
    const orderedTrackIds = req.body?.orderedTrackIds;
    if (
      !Array.isArray(orderedTrackIds) ||
      !orderedTrackIds.every((v) => Number.isInteger(v) && v > 0)
    ) {
      res.status(400).json({ error: 'orderedTrackIds must be an array of positive track IDs.' });
      return;
    }
    try {
      const updated = deps.playlistRepo.reorderTracks(id, orderedTrackIds);
      if (!updated) {
        res.status(404).json({ error: `Playlist #${id} not found.` });
        return;
      }
      res.json({ playlist: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/:id/sync', async (req, res) => {
    const id = parseIdParam(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Invalid playlist ID.' });
      return;
    }
    try {
      const result = await deps.playlistSync.syncPlaylistToPlex(id);
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = message.includes('not found')
        ? 404
        : message.includes('empty') || message.includes('Configure Plex')
          ? 400
          : 502;
      res.status(status).json({ error: message });
    }
  });

  router.post('/:id/pull', async (req, res) => {
    const id = parseIdParam(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Invalid playlist ID.' });
      return;
    }
    const overwrite = Boolean(req.body?.overwrite);
    try {
      const result = await deps.playlistSync.pullPlexPlaylist(id, { overwrite });
      res.json(result);
    } catch (err) {
      if (err instanceof PlaylistSyncError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof PlexClientError) {
        res.status(err.statusCode === 404 ? 404 : 502).json({ error: err.message });
        return;
      }
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}
