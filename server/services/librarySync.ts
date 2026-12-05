import type { SettingsRepo } from '../db/settingsRepo.js';
import type { TrackRepo, UpsertTrackInput } from '../db/trackRepo.js';
import type { PlexArtistMetadata, PlexClient } from './plexClient.js';
import type { LogBuffer } from './logBuffer.js';
import { normalizeExact } from './normalize.js';
import type { LibraryStatus, SyncRunRecord } from '../../shared/types.js';

export interface LibrarySyncOptions {
  /** Override timer factory in tests if desired */
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
  onSyncError?: (error: Error) => void;
  logger?: LogBuffer;
}

export class LibrarySyncService {
  private activeSync: Promise<SyncRunRecord> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private nextScheduledSyncAt: string | null = null;
  private readonly setIntervalFn: typeof setInterval;
  private readonly clearIntervalFn: typeof clearInterval;
  private readonly onSyncError?: (error: Error) => void;
  private readonly logger?: LogBuffer;

  constructor(
    private readonly settingsRepo: SettingsRepo,
    private readonly trackRepo: TrackRepo,
    private readonly plexClient: PlexClient,
    options: LibrarySyncOptions = {},
  ) {
    this.setIntervalFn = options.setIntervalFn ?? setInterval;
    this.clearIntervalFn = options.clearIntervalFn ?? clearInterval;
    this.onSyncError = options.onSyncError;
    this.logger = options.logger;
  }

  isSyncing(): boolean {
    return this.activeSync !== null;
  }

  getStatus(): LibraryStatus {
    const stats = this.trackRepo.getStats();
    const settings = this.settingsRepo.getSettings();
    const lastRun = this.trackRepo.getLastSyncRun();

    return {
      totalTracks: stats.totalTracks,
      totalArtists: stats.totalArtists,
      totalAlbums: stats.totalAlbums,
      syncing: this.isSyncing(),
      syncIntervalMinutes: settings.syncIntervalMinutes,
      nextScheduledSyncAt: this.nextScheduledSyncAt,
      lastRun,
    };
  }

  /**
   * Starts or reschedules the automatic Plex library sync timer based on
   * the configured `syncIntervalMinutes` setting (0 disables auto-sync).
   */
  configureScheduler(): void {
    this.stopScheduler();

    const { syncIntervalMinutes } = this.settingsRepo.getSettings();
    if (!Number.isFinite(syncIntervalMinutes) || syncIntervalMinutes <= 0) {
      this.nextScheduledSyncAt = null;
      return;
    }

    const intervalMs = Math.max(1, syncIntervalMinutes) * 60_000;
    this.nextScheduledSyncAt = new Date(Date.now() + intervalMs).toISOString();

    const handle = this.setIntervalFn(() => {
      this.nextScheduledSyncAt = new Date(Date.now() + intervalMs).toISOString();
      const current = this.settingsRepo.getSettings();
      if (!current.plexUrl || !current.plexToken) {
        return;
      }
      this.syncNow().catch((err) => {
        if (this.onSyncError) {
          this.onSyncError(err instanceof Error ? err : new Error(String(err)));
        }
      });
    }, intervalMs);

    if (typeof handle === 'object' && handle !== null && 'unref' in handle && typeof handle.unref === 'function') {
      handle.unref();
    }
    this.timer = handle;
  }

  stopScheduler(): void {
    if (this.timer !== null) {
      this.clearIntervalFn(this.timer);
      this.timer = null;
    }
    this.nextScheduledSyncAt = null;
  }

  /**
   * Synchronizes configured Plex music library sections into the local SQLite database.
   * Coalesces concurrent requests onto the active sync promise.
   */
  async syncNow(signal?: AbortSignal): Promise<SyncRunRecord> {
    if (this.activeSync) {
      return this.activeSync;
    }

    const runPromise = this.performSync(signal).finally(() => {
      this.activeSync = null;
    });
    this.activeSync = runPromise;
    return runPromise;
  }

  private async performSync(signal?: AbortSignal): Promise<SyncRunRecord> {
    const settings = this.settingsRepo.getSettings();
    if (!settings.plexUrl || !settings.plexToken) {
      throw new Error('Configure Plex Server URL and Plex Token in Settings before syncing.');
    }

    const startedAt = new Date().toISOString();
    const runId = this.trackRepo.startSyncRun(settings.plexSectionIds, startedAt);
    this.logger?.info('library-sync', 'Starting Plex library sync...');

    try {
      const identity = await this.plexClient.getIdentity(
        settings.plexUrl,
        settings.plexToken,
        signal,
      );
      this.settingsRepo.setMachineId(identity.machineIdentifier);

      const availableSections = await this.plexClient.getMusicSections(
        settings.plexUrl,
        settings.plexToken,
        signal,
      );

      if (availableSections.length === 0) {
        throw new Error('No music library sections (type="artist") found on this Plex server.');
      }

      let targetSections = availableSections;
      if (settings.plexSectionIds.length > 0) {
        const wanted = new Set(settings.plexSectionIds);
        targetSections = availableSections.filter((sec) => wanted.has(sec.key));
        if (targetSections.length === 0) {
          throw new Error(
            `Configured Plex music section IDs (${settings.plexSectionIds.join(', ')}) were not found on the server.`,
          );
        }
      }

      const allTracks: UpsertTrackInput[] = [];
      for (const section of targetSections) {
        this.logger?.info('library-sync', `Fetching artists & tracks from section "${section.title}" (ID ${section.key})...`);

        const artistByKey = new Map<string, PlexArtistMetadata>();
        const artistByName = new Map<string, PlexArtistMetadata>();
        try {
          const artists = await this.plexClient.getSectionArtists(
            settings.plexUrl,
            settings.plexToken,
            section.key,
            signal,
          );
          for (const artist of artists) {
            artistByKey.set(artist.ratingKey, artist);
            const norm = normalizeExact(artist.title);
            if (norm && !artistByName.has(norm)) {
              artistByName.set(norm, artist);
            }
          }
        } catch (err) {
          this.logger?.warn(
            'library-sync',
            `Artist metadata fetch skipped for "${section.title}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        const sectionTracks = await this.plexClient.getSectionTracks(
          settings.plexUrl,
          settings.plexToken,
          section.key,
          signal,
        );
        this.logger?.info(
          'library-sync',
          `Fetched ${sectionTracks.length.toLocaleString()} tracks from "${section.title}"`,
        );
        for (const track of sectionTracks) {
          const artistMeta =
            (track.grandparentRatingKey ? artistByKey.get(track.grandparentRatingKey) : undefined) ??
            artistByName.get(normalizeExact(track.albumArtist)) ??
            artistByName.get(normalizeExact(track.artist));

          if (artistMeta) {
            track.artistMbid = track.artistMbid ?? artistMeta.mbid;
            track.genres = [...(track.genres ?? []), ...artistMeta.genres];
            track.styles = [...(track.styles ?? []), ...artistMeta.styles];
            track.moods = [...(track.moods ?? []), ...artistMeta.moods];
          }
          allTracks.push(track);
        }
      }

      this.logger?.info(
        'library-sync',
        `Writing ${allTracks.length.toLocaleString()} tracks to SQLite cache...`,
      );
      const syncedAt = new Date().toISOString();
      const { upserted, removed } = this.trackRepo.syncLibrarySnapshot(allTracks, syncedAt);

      this.trackRepo.completeSyncRun(runId, {
        status: 'success',
        tracksSynced: upserted,
        tracksRemoved: removed,
        sectionsSynced: targetSections.map((s) => `${s.key}:${s.title}`),
        finishedAt: syncedAt,
      });

      this.logger?.info(
        'library-sync',
        `Sync completed: ${upserted.toLocaleString()} tracks cached, ${removed.toLocaleString()} stale removed.`,
      );

      const completed = this.trackRepo.getLastSyncRun();
      if (!completed) {
        throw new Error('Failed to retrieve sync run record after sync');
      }
      return completed;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger?.error('library-sync', `Library sync failed: ${message}`, err);
      this.trackRepo.completeSyncRun(runId, {
        status: 'error',
        errorMessage: message,
      });
      throw err;
    }
  }
}
