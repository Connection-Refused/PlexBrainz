import { Router } from 'express';
import type { TrackRepo } from '../db/trackRepo.js';
import type { PlaylistRepo } from '../db/playlistRepo.js';
import type { SettingsRepo } from '../db/settingsRepo.js';
import type { PlaylistChainService } from '../services/playlistChain.js';
import { PlaylistSyncError, type PlaylistSyncService } from '../services/playlistSync.js';
import type { PlaylistSchedulerService } from '../services/playlistScheduler.js';
import type { LidarrClient } from '../services/lidarrClient.js';
import { PlexClientError } from '../services/plexClient.js';
import type {
  ChainControlOptions,
  ChainFilters,
  ContinueChainRequest,
  GeneratePlaylistRequest,
  UpdatePlaylistScheduleRequest,
} from '../../shared/types.js';

function parseIdParam(raw: unknown): number | null {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

function parseStringArray(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error('Filter tag lists must be arrays of strings.');
  }
  return raw.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean);
}

function parseOptionalYear(raw: unknown, label: string): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1000 || n > 3000) {
    throw new Error(`${label} must be a 4-digit year.`);
  }
  return n;
}

function parseChainControls(body: Partial<ChainControlOptions>): ChainControlOptions {
  const controls: ChainControlOptions = {};

  if (body.artistCooldown !== undefined) {
    const n = Number(body.artistCooldown);
    if (!Number.isInteger(n) || n < 0 || n > 20) {
      throw new Error('artistCooldown must be an integer between 0 and 20.');
    }
    controls.artistCooldown = n;
  }

  if (body.discoveryBias !== undefined) {
    const n = Number(body.discoveryBias);
    if (!Number.isFinite(n) || n < 0 || n > 1) {
      throw new Error('discoveryBias must be a number between 0 and 1.');
    }
    controls.discoveryBias = n;
  }

  if (body.similarLimit !== undefined) {
    const n = Number(body.similarLimit);
    if (!Number.isInteger(n) || n < 1 || n > 200) {
      throw new Error('similarLimit must be an integer between 1 and 200.');
    }
    controls.similarLimit = n;
  }

  if (body.backtrackDepth !== undefined) {
    const n = Number(body.backtrackDepth);
    if (!Number.isInteger(n) || n < 0 || n > 20) {
      throw new Error('backtrackDepth must be an integer between 0 and 20.');
    }
    controls.backtrackDepth = n;
  }

  if (body.filters !== undefined && body.filters !== null) {
    if (typeof body.filters !== 'object' || Array.isArray(body.filters)) {
      throw new Error('filters must be an object.');
    }
    const rawFilters = body.filters as ChainFilters;
    const filters: ChainFilters = {
      genres: parseStringArray(rawFilters.genres),
      styles: parseStringArray(rawFilters.styles),
      moods: parseStringArray(rawFilters.moods),
      yearMin: parseOptionalYear(rawFilters.yearMin, 'yearMin'),
      yearMax: parseOptionalYear(rawFilters.yearMax, 'yearMax'),
    };
    if (
      filters.yearMin !== undefined &&
      filters.yearMin !== null &&
      filters.yearMax !== undefined &&
      filters.yearMax !== null &&
      filters.yearMin > filters.yearMax
    ) {
      throw new Error('yearMin cannot be greater than yearMax.');
    }
    controls.filters = filters;
  }

  return controls;
}

export function createPlaylistsRouter(deps: {
  trackRepo: TrackRepo;
  playlistRepo: PlaylistRepo;
  playlistChain: PlaylistChainService;
  playlistSync: PlaylistSyncService;
  playlistScheduler?: PlaylistSchedulerService;
  settingsRepo?: SettingsRepo;
  lidarrClient?: LidarrClient;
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

  router.get('/:id/tags', (req, res) => {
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
    const ratingKeys = playlist.tracks.map((t) => t.ratingKey);
    res.json({ tags: deps.trackRepo.getTagsForRatingKeys(ratingKeys) });
  });

  router.post('/generate', async (req, res) => {
    const body = (req.body ?? {}) as Partial<GeneratePlaylistRequest>;
    const singleSeed = typeof body.seedRatingKey === 'string' ? body.seedRatingKey.trim() : '';

    let seedRatingKeys: string[] = [];
    if (body.seedRatingKeys !== undefined) {
      if (!Array.isArray(body.seedRatingKeys) || !body.seedRatingKeys.every((k) => typeof k === 'string')) {
        res.status(400).json({ error: 'seedRatingKeys must be an array of track ratingKey strings.' });
        return;
      }
      seedRatingKeys = Array.from(new Set(body.seedRatingKeys.map((k) => k.trim()).filter(Boolean)));
    } else if (singleSeed) {
      seedRatingKeys = [singleSeed];
    }

    const seedRatingKey = seedRatingKeys[0] ?? singleSeed;
    const limit = Number(body.limit);
    const name = typeof body.name === 'string' ? body.name.trim() : undefined;
    const seedMode = body.seedMode;

    if (seedRatingKeys.length === 0) {
      res.status(400).json({ error: 'seedRatingKey or seedRatingKeys is required.' });
      return;
    }
    if (seedMode !== undefined && seedMode !== 'blend' && seedMode !== 'bridge') {
      res.status(400).json({ error: 'seedMode must be either "blend" or "bridge".' });
      return;
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      res.status(400).json({ error: 'limit must be an integer between 1 and 200.' });
      return;
    }
    if (limit < seedRatingKeys.length) {
      res.status(400).json({
        error: `limit (${limit}) must be at least the number of selected seed tracks (${seedRatingKeys.length}).`,
      });
      return;
    }

    let controls: ChainControlOptions;
    try {
      controls = parseChainControls(body);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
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
          seedRatingKeys,
          seedMode,
          limit,
          name,
          ...controls,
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
        seedRatingKeys,
        seedMode,
        limit,
        name,
        ...controls,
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

    let controls: ChainControlOptions;
    try {
      controls = parseChainControls(body);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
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
          ...controls,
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
        ...controls,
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

  router.post('/:id/tracks/:trackId/swap', async (req, res) => {
    const id = parseIdParam(req.params.id);
    const trackId = parseIdParam(req.params.trackId);
    if (!id || !trackId) {
      res.status(400).json({ error: 'Invalid playlist or track ID.' });
      return;
    }

    let controls: ChainControlOptions;
    try {
      controls = parseChainControls((req.body ?? {}) as Partial<ChainControlOptions>);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    try {
      const result = await deps.playlistChain.swapTrack({
        playlistId: id,
        trackId,
        ...controls,
        signal: abortController.signal,
      });
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = message.includes('not found')
        ? 404
        : message.includes('No alternative unused candidates')
          ? 409
          : message.includes('cannot be swapped') || message.includes('must be')
            ? 400
            : 502;
      res.status(status).json({ error: message });
    }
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

  router.get('/:id/missing', (req, res) => {
    const id = parseIdParam(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Invalid playlist ID.' });
      return;
    }
    const playlist = deps.playlistRepo.getPlaylistSummary(id);
    if (!playlist) {
      res.status(404).json({ error: `Playlist #${id} not found.` });
      return;
    }
    const missing = deps.playlistRepo.getMissingTracks(id, 200);
    res.json({ missing });
  });

  router.post('/:id/missing/lidarr', async (req, res) => {
    const id = parseIdParam(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Invalid playlist ID.' });
      return;
    }
    if (!deps.lidarrClient || !deps.settingsRepo) {
      res.status(501).json({ ok: false, error: 'Lidarr integration is not enabled.' });
      return;
    }
    const settings = deps.settingsRepo.getSettings();
    if (!settings.lidarrUrl || !settings.lidarrApiKey) {
      res.status(400).json({
        ok: false,
        error: 'Configure Lidarr URL and API Key in Settings first.',
      });
      return;
    }

    const body = (req.body ?? {}) as {
      artist?: string;
      title?: string;
      recordingMbid?: string | null;
    };
    const artist = typeof body.artist === 'string' ? body.artist.trim() : '';
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!artist || !title) {
      res.status(400).json({ ok: false, error: 'artist and title are required.' });
      return;
    }

    try {
      const result = await deps.lidarrClient.addAlbumForTrack({
        lidarrUrl: settings.lidarrUrl,
        lidarrApiKey: settings.lidarrApiKey,
        artist,
        title,
        recordingMbid: typeof body.recordingMbid === 'string' ? body.recordingMbid : null,
        qualityProfileId: settings.lidarrQualityProfileId,
        metadataProfileId: settings.lidarrMetadataProfileId,
        rootFolderPath: settings.lidarrRootFolderPath,
      });
      res.status(result.ok ? 200 : 422).json(result);
    } catch (err) {
      res.status(502).json({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.put('/:id/schedule', (req, res) => {
    const id = parseIdParam(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Invalid playlist ID.' });
      return;
    }

    const body = (req.body ?? {}) as Partial<UpdatePlaylistScheduleRequest>;
    const interval = Number(body.scheduleIntervalMinutes);
    if (!Number.isFinite(interval) || interval < 0 || interval > 43200) {
      res.status(400).json({
        error: 'scheduleIntervalMinutes must be between 0 (disabled) and 43200.',
      });
      return;
    }

    if (
      body.scheduleMode !== undefined &&
      body.scheduleMode !== 'regenerate' &&
      body.scheduleMode !== 'rotate'
    ) {
      res.status(400).json({ error: 'scheduleMode must be "regenerate" or "rotate".' });
      return;
    }

    if (body.scheduleRotateCount !== undefined) {
      const n = Number(body.scheduleRotateCount);
      if (!Number.isInteger(n) || n < 1 || n > 100) {
        res.status(400).json({ error: 'scheduleRotateCount must be an integer between 1 and 100.' });
        return;
      }
    }

    const updated = deps.playlistRepo.updatePlaylistSchedule(id, {
      scheduleIntervalMinutes: Math.floor(interval),
      scheduleMode: body.scheduleMode,
      scheduleRotateCount:
        body.scheduleRotateCount !== undefined ? Math.floor(Number(body.scheduleRotateCount)) : undefined,
      scheduleAutoSync:
        body.scheduleAutoSync !== undefined ? Boolean(body.scheduleAutoSync) : undefined,
    });
    if (!updated) {
      res.status(404).json({ error: `Playlist #${id} not found.` });
      return;
    }
    const detail = deps.playlistRepo.getPlaylist(id);
    res.json({ playlist: detail });
  });

  router.post('/:id/schedule/run', async (req, res) => {
    const id = parseIdParam(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Invalid playlist ID.' });
      return;
    }
    if (!deps.playlistScheduler) {
      res.status(501).json({ error: 'Playlist scheduler is not enabled.' });
      return;
    }
    try {
      const playlist = await deps.playlistScheduler.runPlaylistSchedule(id);
      res.json({ playlist });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(message.includes('not found') ? 404 : 500).json({ error: message });
    }
  });

  return router;
}
