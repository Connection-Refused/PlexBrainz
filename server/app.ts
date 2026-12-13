import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { loadEnvDefaults, type EnvDefaults } from './config.js';
import { AppDatabase } from './db/database.js';
import { SettingsRepo } from './db/settingsRepo.js';
import { TrackRepo } from './db/trackRepo.js';
import { PlaylistRepo } from './db/playlistRepo.js';
import { PlexClient, type FetchLike } from './services/plexClient.js';
import { LidarrClient } from './services/lidarrClient.js';
import { ListenBrainzClient } from './services/listenbrainzClient.js';
import { LibrarySyncService } from './services/librarySync.js';
import { PlaylistChainService } from './services/playlistChain.js';
import { PlaylistSyncService } from './services/playlistSync.js';
import { PlaylistSchedulerService } from './services/playlistScheduler.js';
import { VersionCheckService } from './services/versionCheck.js';
import { LogBuffer } from './services/logBuffer.js';
import { createSettingsRouter } from './routes/settings.js';
import { createLibraryRouter } from './routes/library.js';
import { createPlaylistsRouter } from './routes/playlists.js';
import { createLogsRouter } from './routes/logs.js';

export interface CreateAppOptions {
  envDefaults?: Partial<EnvDefaults>;
  dbPath?: string;
  fetchFn?: FetchLike;
  clientDistDir?: string;
  chainRequestDelayMs?: number;
  playlistSyncChunkSize?: number;
  startScheduler?: boolean;
}

export interface AppInstance {
  app: Express;
  database: AppDatabase;
  settingsRepo: SettingsRepo;
  trackRepo: TrackRepo;
  playlistRepo: PlaylistRepo;
  plexClient: PlexClient;
  listenBrainzClient: ListenBrainzClient;
  librarySync: LibrarySyncService;
  playlistChain: PlaylistChainService;
  playlistSync: PlaylistSyncService;
  playlistScheduler: PlaylistSchedulerService;
  logBuffer: LogBuffer;
  close: () => void;
}

export function createApp(options: CreateAppOptions = {}): AppInstance {
  const baseDefaults = loadEnvDefaults();
  const envDefaults: EnvDefaults = {
    ...baseDefaults,
    ...options.envDefaults,
  };

  const database = new AppDatabase(options.dbPath ?? envDefaults.dbPath);
  const settingsRepo = new SettingsRepo(database, envDefaults);
  const trackRepo = new TrackRepo(database);
  const playlistRepo = new PlaylistRepo(database);

  const plexClient = new PlexClient({ fetchFn: options.fetchFn });
  const lidarrClient = new LidarrClient({ fetchFn: options.fetchFn });
  const listenBrainzClient = new ListenBrainzClient({ fetchFn: options.fetchFn });
  const logBuffer = new LogBuffer();
  const librarySync = new LibrarySyncService(settingsRepo, trackRepo, plexClient, {
    logger: logBuffer,
    onSyncError: (err) => {
      logBuffer.error('scheduler', `Scheduled library sync failed: ${err.message}`, err);
    },
  });
  const playlistChain = new PlaylistChainService(
    trackRepo,
    playlistRepo,
    listenBrainzClient,
    {
      requestDelayMs: options.chainRequestDelayMs ?? 150,
      getDefaultControls: () => {
        const s = settingsRepo.getSettings();
        return {
          artistCooldown: s.defaultArtistCooldown,
          discoveryBias: s.defaultDiscoveryBias,
          similarLimit: s.defaultSimilarLimit,
        };
      },
      logger: logBuffer,
    },
  );
  const playlistSync = new PlaylistSyncService(settingsRepo, playlistRepo, plexClient, {
    chunkSize: options.playlistSyncChunkSize ?? 50,
    trackRepo,
  });
  const playlistScheduler = new PlaylistSchedulerService(
    playlistRepo,
    settingsRepo,
    playlistChain,
    playlistSync,
    { logger: logBuffer },
  );
  const versionCheck = new VersionCheckService({ fetchFn: options.fetchFn });

  if (options.startScheduler) {
    librarySync.configureScheduler();
    playlistScheduler.start();
  }

  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'plexbrainz' });
  });

  app.get('/api/version', async (_req, res) => {
    const info = await versionCheck.getVersionInfo();
    res.json(info);
  });

  app.use(
    '/api/settings',
    createSettingsRouter({
      settingsRepo,
      plexClient,
      lidarrClient,
      librarySync,
    }),
  );

  app.use(
    '/api/library',
    createLibraryRouter({
      settingsRepo,
      trackRepo,
      plexClient,
      librarySync,
    }),
  );

  app.use(
    '/api/playlists',
    createPlaylistsRouter({
      trackRepo,
      playlistRepo,
      playlistChain,
      playlistSync,
      playlistScheduler,
      settingsRepo,
      lidarrClient,
    }),
  );

  app.use('/api/logs', createLogsRouter({ logBuffer }));

  logBuffer.info('server', `PlexBrainz v${versionCheck.getCurrentVersion()} initialized.`);

  // Unknown API routes return clean JSON 404
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Serve production client build when available
  const clientDistDir = options.clientDistDir;
  if (clientDistDir && fs.existsSync(path.join(clientDistDir, 'index.html'))) {
    app.use(express.static(clientDistDir));
    app.use((req, res, next) => {
      if (req.method === 'GET' && !req.path.startsWith('/api/')) {
        res.sendFile(path.join(clientDistDir, 'index.html'));
        return;
      }
      next();
    });
  }

  // Centralized Express error handler
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : 'Internal server error';
    logBuffer.error('http', `${req.method} ${req.path} failed: ${message}`, err);
    const status =
      typeof err === 'object' && err !== null && 'status' in err && typeof err.status === 'number'
        ? err.status
        : 500;
    if (!res.headersSent) {
      res.status(status).json({ error: message });
    }
  });

  return {
    app,
    database,
    settingsRepo,
    trackRepo,
    playlistRepo,
    plexClient,
    listenBrainzClient,
    librarySync,
    playlistChain,
    playlistSync,
    playlistScheduler,
    logBuffer,
    close: () => {
      librarySync.stopScheduler();
      playlistScheduler.stop();
      database.close();
    },
  };
}
