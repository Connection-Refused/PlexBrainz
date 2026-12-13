import type { PlaylistRepo } from '../db/playlistRepo.js';
import type { SettingsRepo } from '../db/settingsRepo.js';
import type { PlaylistDetail } from '../../shared/types.js';
import type { PlaylistChainService } from './playlistChain.js';
import type { PlaylistSyncService } from './playlistSync.js';
import type { LogBuffer } from './logBuffer.js';

export interface PlaylistSchedulerOptions {
  checkIntervalMs?: number;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
  logger?: LogBuffer;
}

export class PlaylistSchedulerService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly runningIds = new Set<number>();
  private readonly checkIntervalMs: number;
  private readonly setIntervalFn: typeof setInterval;
  private readonly clearIntervalFn: typeof clearInterval;
  private readonly logger?: LogBuffer;

  constructor(
    private readonly playlistRepo: PlaylistRepo,
    private readonly settingsRepo: SettingsRepo,
    private readonly playlistChain: PlaylistChainService,
    private readonly playlistSync: PlaylistSyncService,
    options: PlaylistSchedulerOptions = {},
  ) {
    this.checkIntervalMs = options.checkIntervalMs ?? 60_000;
    this.setIntervalFn = options.setIntervalFn ?? setInterval;
    this.clearIntervalFn = options.clearIntervalFn ?? clearInterval;
    this.logger = options.logger;
  }

  start(): void {
    this.stop();
    const handle = this.setIntervalFn(() => {
      void this.runDuePlaylists();
    }, this.checkIntervalMs);
    if (typeof (handle as { unref?: () => void }).unref === 'function') {
      (handle as { unref: () => void }).unref();
    }
    this.timer = handle;
  }

  stop(): void {
    if (this.timer) {
      this.clearIntervalFn(this.timer);
      this.timer = null;
    }
  }

  async runDuePlaylists(): Promise<number> {
    const due = this.playlistRepo.listDueScheduledPlaylists(new Date().toISOString());
    let executed = 0;
    for (const item of due) {
      if (this.runningIds.has(item.id)) continue;
      try {
        await this.runPlaylistSchedule(item.id);
        executed += 1;
      } catch {
        // Error already recorded on the playlist schedule state
      }
    }
    return executed;
  }

  async runPlaylistSchedule(playlistId: number): Promise<PlaylistDetail> {
    if (this.runningIds.has(playlistId)) {
      throw new Error(`Scheduled refresh for playlist #${playlistId} is already running.`);
    }

    const playlist = this.playlistRepo.getPlaylist(playlistId);
    if (!playlist) {
      throw new Error(`Playlist #${playlistId} not found.`);
    }

    this.runningIds.add(playlistId);
    const intervalMinutes = playlist.scheduleIntervalMinutes;
    const nextRunAt =
      intervalMinutes > 0
        ? new Date(Date.now() + intervalMinutes * 60_000).toISOString()
        : null;

    try {
      this.logger?.info(
        'playlist-scheduler',
        `Running scheduled ${playlist.scheduleMode} refresh for "${playlist.name}" (#${playlistId})`,
      );

      if (playlist.scheduleMode === 'rotate' && playlist.tracks.length > 0) {
        const rotateCount = Math.max(1, playlist.scheduleRotateCount);
        const trimmed = this.playlistRepo.trimOldestTracks(playlistId, rotateCount);
        const currentCount = trimmed?.tracks.length ?? playlist.tracks.length;
        const targetLimit = Math.max(playlist.targetLimit, currentCount + rotateCount);
        await this.playlistChain.continuePlaylist({
          playlistId,
          additionalTracks: rotateCount,
          targetLimit,
          fallbackToEarlierTracks: true,
        });
      } else {
        const seedKeys =
          playlist.seedRatingKeys && playlist.seedRatingKeys.length > 0
            ? playlist.seedRatingKeys
            : playlist.seedRatingKey
              ? [playlist.seedRatingKey]
              : playlist.tracks[0]
                ? [playlist.tracks[0].ratingKey]
                : [];

        if (seedKeys.length === 0) {
          throw new Error('Playlist has no seed tracks or existing tracks to regenerate from.');
        }

        const limit = Math.max(seedKeys.length, playlist.targetLimit || playlist.tracks.length || 25);
        await this.playlistChain.generatePlaylist({
          existingPlaylistId: playlistId,
          seedRatingKeys: seedKeys,
          seedMode:
            playlist.seedMode === 'blend' || playlist.seedMode === 'bridge'
              ? playlist.seedMode
              : undefined,
          limit,
          name: playlist.name,
        });
      }

      if (playlist.scheduleAutoSync) {
        const settings = this.settingsRepo.getSettings();
        if (settings.plexUrl && settings.plexToken) {
          await this.playlistSync.syncPlaylistToPlex(playlistId);
        } else {
          this.logger?.warn(
            'playlist-scheduler',
            `Skipped auto-sync for "${playlist.name}" (#${playlistId}): Plex URL/Token not configured.`,
          );
        }
      }

      this.playlistRepo.recordScheduleRun(playlistId, {
        status: 'success',
        error: null,
        nextRunAt,
      });

      const updated = this.playlistRepo.getPlaylist(playlistId);
      if (!updated) {
        throw new Error(`Playlist #${playlistId} disappeared after scheduled run.`);
      }
      return updated;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger?.error(
        'playlist-scheduler',
        `Scheduled refresh failed for "${playlist.name}" (#${playlistId}): ${message}`,
        err,
      );
      this.playlistRepo.recordScheduleRun(playlistId, {
        status: 'error',
        error: message,
        nextRunAt,
      });
      throw err;
    } finally {
      this.runningIds.delete(playlistId);
    }
  }
}
