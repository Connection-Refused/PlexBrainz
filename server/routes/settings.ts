import { Router } from 'express';
import { toPublicSettings, validatePlexUrl } from '../config.js';
import type { SettingsRepo } from '../db/settingsRepo.js';
import type { PlexClient } from '../services/plexClient.js';
import type { LibrarySyncService } from '../services/librarySync.js';
import type { PlexTestResult, UpdateSettingsPayload } from '../../shared/types.js';

export function createSettingsRouter(deps: {
  settingsRepo: SettingsRepo;
  plexClient: PlexClient;
  librarySync: LibrarySyncService;
}): Router {
  const router = Router();

  router.get('/', (_req, res) => {
    const settings = deps.settingsRepo.getSettings();
    res.json({ settings: toPublicSettings(settings) });
  });

  router.put('/', (req, res) => {
    const body = (req.body ?? {}) as UpdateSettingsPayload;

    if (body.plexUrl !== undefined) {
      if (typeof body.plexUrl !== 'string') {
        res.status(400).json({ error: 'plexUrl must be a string.' });
        return;
      }
      const urlErr = validatePlexUrl(body.plexUrl);
      if (urlErr) {
        res.status(400).json({ error: urlErr });
        return;
      }
    }

    if (body.syncIntervalMinutes !== undefined) {
      const n = Number(body.syncIntervalMinutes);
      if (!Number.isFinite(n) || n < 0 || n > 43200) {
        res.status(400).json({
          error: 'syncIntervalMinutes must be a number between 0 (manual only) and 43200.',
        });
        return;
      }
    }

    if (body.plexSectionIds !== undefined) {
      if (!Array.isArray(body.plexSectionIds)) {
        res.status(400).json({ error: 'plexSectionIds must be an array of section IDs.' });
        return;
      }
    }

    const updated = deps.settingsRepo.updateSettings({
      plexUrl: body.plexUrl,
      plexToken: typeof body.plexToken === 'string' ? body.plexToken : undefined,
      clearPlexToken: Boolean(body.clearPlexToken),
      plexSectionIds: body.plexSectionIds?.map((s) => String(s).trim()).filter(Boolean),
      lastfmApiKey: typeof body.lastfmApiKey === 'string' ? body.lastfmApiKey : undefined,
      clearLastfmApiKey: Boolean(body.clearLastfmApiKey),
      syncIntervalMinutes:
        body.syncIntervalMinutes !== undefined ? Math.floor(Number(body.syncIntervalMinutes)) : undefined,
    });

    deps.librarySync.configureScheduler();
    res.json({
      settings: toPublicSettings(updated),
      libraryStatus: deps.librarySync.getStatus(),
    });
  });

  router.post('/test-plex', async (req, res) => {
    const body = (req.body ?? {}) as { plexUrl?: string; plexToken?: string };
    const stored = deps.settingsRepo.getSettings();
    const plexUrl =
      typeof body.plexUrl === 'string' && body.plexUrl.trim() !== ''
        ? body.plexUrl.trim()
        : stored.plexUrl;
    const plexToken =
      typeof body.plexToken === 'string' && body.plexToken.trim() !== ''
        ? body.plexToken.trim()
        : stored.plexToken;

    const urlErr = validatePlexUrl(plexUrl);
    if (urlErr) {
      const result: PlexTestResult = { ok: false, error: urlErr };
      res.status(400).json(result);
      return;
    }

    if (!plexUrl || !plexToken) {
      const result: PlexTestResult = {
        ok: false,
        error: 'Both Plex Server URL and Plex Token are required to test the connection.',
      };
      res.status(400).json(result);
      return;
    }

    try {
      const identity = await deps.plexClient.getIdentity(plexUrl, plexToken);
      const sections = await deps.plexClient.getMusicSections(plexUrl, plexToken);
      const result: PlexTestResult = {
        ok: true,
        friendlyName: identity.friendlyName,
        machineIdentifier: identity.machineIdentifier,
        version: identity.version,
        sections,
      };
      res.json(result);
    } catch (err) {
      const result: PlexTestResult = {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      res.status(502).json(result);
    }
  });

  router.get('/plex-sections', async (_req, res) => {
    const stored = deps.settingsRepo.getSettings();
    if (!stored.plexUrl || !stored.plexToken) {
      res.status(400).json({ error: 'Configure Plex Server URL and Plex Token first.' });
      return;
    }
    try {
      const sections = await deps.plexClient.getMusicSections(stored.plexUrl, stored.plexToken);
      res.json({ sections });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}
