import { Router } from 'express';
import { toPublicSettings, validatePlexUrl } from '../config.js';
import type { SettingsRepo } from '../db/settingsRepo.js';
import type { PlexClient } from '../services/plexClient.js';
import type { LidarrClient } from '../services/lidarrClient.js';
import type { LibrarySyncService } from '../services/librarySync.js';
import type {
  LidarrTestResult,
  PlexPinPollResult,
  PlexTestResult,
  UpdateSettingsPayload,
} from '../../shared/types.js';

export function createSettingsRouter(deps: {
  settingsRepo: SettingsRepo;
  plexClient: PlexClient;
  lidarrClient?: LidarrClient;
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

    if (body.defaultArtistCooldown !== undefined) {
      const n = Number(body.defaultArtistCooldown);
      if (!Number.isInteger(n) || n < 0 || n > 20) {
        res.status(400).json({
          error: 'defaultArtistCooldown must be an integer between 0 and 20.',
        });
        return;
      }
    }

    if (body.defaultDiscoveryBias !== undefined) {
      const n = Number(body.defaultDiscoveryBias);
      if (!Number.isFinite(n) || n < 0 || n > 1) {
        res.status(400).json({
          error: 'defaultDiscoveryBias must be a number between 0 and 1.',
        });
        return;
      }
    }

    if (body.defaultSimilarLimit !== undefined) {
      const n = Number(body.defaultSimilarLimit);
      if (!Number.isInteger(n) || n < 20 || n > 200) {
        res.status(400).json({
          error: 'defaultSimilarLimit must be an integer between 20 and 200.',
        });
        return;
      }
    }

    const updated = deps.settingsRepo.updateSettings({
      plexUrl: body.plexUrl,
      plexToken: typeof body.plexToken === 'string' ? body.plexToken : undefined,
      plexMachineId: typeof body.plexMachineId === 'string' ? body.plexMachineId : undefined,
      clearPlexToken: Boolean(body.clearPlexToken),
      plexSectionIds: body.plexSectionIds?.map((s) => String(s).trim()).filter(Boolean),
      syncIntervalMinutes:
        body.syncIntervalMinutes !== undefined ? Math.floor(Number(body.syncIntervalMinutes)) : undefined,
      defaultArtistCooldown:
        body.defaultArtistCooldown !== undefined
          ? Math.floor(Number(body.defaultArtistCooldown))
          : undefined,
      defaultDiscoveryBias:
        body.defaultDiscoveryBias !== undefined ? Number(body.defaultDiscoveryBias) : undefined,
      defaultSimilarLimit:
        body.defaultSimilarLimit !== undefined
          ? Math.floor(Number(body.defaultSimilarLimit))
          : undefined,
      lidarrUrl: typeof body.lidarrUrl === 'string' ? body.lidarrUrl : undefined,
      lidarrApiKey: typeof body.lidarrApiKey === 'string' ? body.lidarrApiKey : undefined,
      clearLidarrApiKey: Boolean(body.clearLidarrApiKey),
      lidarrQualityProfileId:
        body.lidarrQualityProfileId === null
          ? null
          : body.lidarrQualityProfileId !== undefined
            ? Math.floor(Number(body.lidarrQualityProfileId))
            : undefined,
      lidarrMetadataProfileId:
        body.lidarrMetadataProfileId === null
          ? null
          : body.lidarrMetadataProfileId !== undefined
            ? Math.floor(Number(body.lidarrMetadataProfileId))
            : undefined,
      lidarrRootFolderPath:
        typeof body.lidarrRootFolderPath === 'string' ? body.lidarrRootFolderPath : undefined,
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

  router.post('/plex-auth/pin', async (_req, res) => {
    try {
      const clientIdentifier = deps.settingsRepo.getOrCreateClientIdentifier();
      const pin = await deps.plexClient.createAuthPin(clientIdentifier);
      res.json(pin);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/plex-auth/pin/:pinId', async (req, res) => {
    const pinId = Number(req.params.pinId);
    if (!Number.isInteger(pinId) || pinId <= 0) {
      res.status(400).json({ error: 'Invalid Plex PIN ID.' });
      return;
    }

    try {
      const clientIdentifier = deps.settingsRepo.getOrCreateClientIdentifier();
      const status = await deps.plexClient.checkAuthPin(pinId, clientIdentifier);
      if (!status.authorized || !status.authToken) {
        const result: PlexPinPollResult = {
          authorized: false,
          expiresAt: status.expiresAt,
        };
        res.json(result);
        return;
      }

      const servers = await deps.plexClient.getAccountResources(status.authToken, clientIdentifier);
      const result: PlexPinPollResult = {
        authorized: true,
        authToken: status.authToken,
        expiresAt: status.expiresAt,
        servers,
      };
      res.json(result);
    } catch (err) {
      res.status(502).json({
        authorized: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.post('/test-lidarr', async (req, res) => {
    if (!deps.lidarrClient) {
      res.status(501).json({ ok: false, error: 'Lidarr client is not enabled.' });
      return;
    }
    const body = (req.body ?? {}) as { lidarrUrl?: string; lidarrApiKey?: string };
    const stored = deps.settingsRepo.getSettings();
    const lidarrUrl =
      typeof body.lidarrUrl === 'string' && body.lidarrUrl.trim() !== ''
        ? body.lidarrUrl.trim()
        : stored.lidarrUrl;
    const lidarrApiKey =
      typeof body.lidarrApiKey === 'string' && body.lidarrApiKey.trim() !== ''
        ? body.lidarrApiKey.trim()
        : stored.lidarrApiKey;

    if (!lidarrUrl || !lidarrApiKey) {
      const result: LidarrTestResult = {
        ok: false,
        error: 'Both Lidarr URL and Lidarr API Key are required to test the connection.',
      };
      res.status(400).json(result);
      return;
    }

    const result = await deps.lidarrClient.testConnection(lidarrUrl, lidarrApiKey);
    res.status(result.ok ? 200 : 502).json(result);
  });

  return router;
}
