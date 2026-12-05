import type { SettingsRepo } from '../db/settingsRepo.js';
import type { PlaylistRepo, AppendPlaylistTrackInput } from '../db/playlistRepo.js';
import type { TrackRepo } from '../db/trackRepo.js';
import { PlexClient, PlexClientError, type PlexPlaylistItemInfo } from './plexClient.js';
import type {
  BulkImportPlexPlaylistItemResult,
  BulkImportPlexPlaylistsResult,
  ImportPlexPlaylistResult,
  PlaylistDetail,
  PlaylistSummary,
  PlexAudioPlaylistSummary,
} from '../../shared/types.js';

export class PlaylistSyncError extends Error {
  public readonly statusCode: number;
  public readonly code?: string;

  constructor(message: string, statusCode = 400, code?: string) {
    super(message);
    this.name = 'PlaylistSyncError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface PlaylistSyncOptions {
  /** Max ratingKeys sent per Plex API request URI (keeps URL query lengths safe) */
  chunkSize?: number;
  trackRepo?: TrackRepo;
}

export interface PlaylistSyncResult {
  playlist: PlaylistDetail;
  plexPlaylistId: string;
  createdNew: boolean;
  chunksSent: number;
  tracksSynced: number;
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export class PlaylistSyncService {
  private readonly chunkSize: number;
  private readonly trackRepo?: TrackRepo;

  constructor(
    private readonly settingsRepo: SettingsRepo,
    private readonly playlistRepo: PlaylistRepo,
    private readonly plexClient: PlexClient,
    options: PlaylistSyncOptions = {},
  ) {
    this.chunkSize = Math.max(1, options.chunkSize ?? 50);
    this.trackRepo = options.trackRepo;
  }

  private requirePlexConfig(): { plexUrl: string; plexToken: string; plexMachineId: string } {
    const settings = this.settingsRepo.getSettings();
    if (!settings.plexUrl || !settings.plexToken) {
      throw new PlaylistSyncError(
        'Configure Plex Server URL and Plex Token in Settings before syncing with Plex.',
        400,
      );
    }
    return {
      plexUrl: settings.plexUrl,
      plexToken: settings.plexToken,
      plexMachineId: settings.plexMachineId,
    };
  }

  private mapPlexItemsToTracks(items: PlexPlaylistItemInfo[]): {
    tracks: AppendPlaylistTrackInput[];
    matchedInCache: number;
    unmatchedCount: number;
  } {
    const cachedByKey = this.trackRepo
      ? this.trackRepo.getByRatingKeys(items.map((item) => item.ratingKey))
      : new Map();

    let matchedInCache = 0;
    let unmatchedCount = 0;

    const tracks: AppendPlaylistTrackInput[] = items.map((item) => {
      const cached = cachedByKey.get(item.ratingKey);
      if (cached) {
        matchedInCache += 1;
        return {
          ratingKey: cached.ratingKey,
          title: cached.title,
          artist: cached.artist,
          album: cached.album,
          durationMs: cached.durationMs,
          thumb: cached.thumb,
          matchScore: null,
          sourceSeedRatingKey: null,
          candidateRank: null,
        };
      }
      unmatchedCount += 1;
      return {
        ratingKey: item.ratingKey,
        title: item.title,
        artist: item.artist,
        album: item.album,
        durationMs: item.durationMs,
        thumb: item.thumb,
        matchScore: null,
        sourceSeedRatingKey: null,
        candidateRank: null,
      };
    });

    return { tracks, matchedInCache, unmatchedCount };
  }

  async listPlexPlaylists(signal?: AbortSignal): Promise<PlexAudioPlaylistSummary[]> {
    const { plexUrl, plexToken } = this.requirePlexConfig();
    const plexPlaylists = await this.plexClient.listAudioPlaylists(plexUrl, plexToken, signal);

    const localByPlexId = new Map<string, PlaylistSummary>();
    for (const local of this.playlistRepo.listPlaylists()) {
      if (local.plexPlaylistId) {
        localByPlexId.set(local.plexPlaylistId, local);
      }
    }

    return plexPlaylists.map((pl) => {
      const linked = localByPlexId.get(pl.plexPlaylistId);
      return {
        ...pl,
        localPlaylistId: linked ? linked.id : null,
        localStatus: linked ? linked.status : null,
      };
    });
  }

  async importPlexPlaylist(
    plexPlaylistId: string,
    signal?: AbortSignal,
  ): Promise<ImportPlexPlaylistResult> {
    const existing = this.playlistRepo.findByPlexPlaylistId(plexPlaylistId);
    if (existing) {
      throw new PlaylistSyncError(
        `Plex playlist "${existing.name}" is already imported as local playlist #${existing.id}.`,
        409,
        'ALREADY_IMPORTED',
      );
    }

    const { plexUrl, plexToken } = this.requirePlexConfig();
    const info = await this.plexClient.getPlaylistDetails(plexUrl, plexToken, plexPlaylistId, signal);
    if (info.smart) {
      throw new PlaylistSyncError(
        'Smart playlists on Plex cannot be imported for manual editing.',
        400,
        'SMART_PLAYLIST',
      );
    }

    const items = await this.plexClient.getPlaylistItems(plexUrl, plexToken, plexPlaylistId, signal);
    const { tracks, matchedInCache, unmatchedCount } = this.mapPlexItemsToTracks(items);

    const syncedAt = new Date().toISOString();
    const playlist = this.playlistRepo.createImportedPlaylist({
      name: info.title,
      plexPlaylistId: info.plexPlaylistId,
      plexSyncedAt: syncedAt,
      tracks,
    });

    return {
      playlist,
      totalTracks: tracks.length,
      matchedInCache,
      unmatchedCount,
    };
  }

  async importPlexPlaylists(
    plexPlaylistIds: string[],
    signal?: AbortSignal,
  ): Promise<BulkImportPlexPlaylistsResult> {
    this.requirePlexConfig();
    const uniqueIds = Array.from(
      new Set(plexPlaylistIds.map((id) => id.trim()).filter(Boolean)),
    );
    if (uniqueIds.length === 0) {
      throw new PlaylistSyncError('Select at least one Plex playlist to import.', 400);
    }

    const imported: ImportPlexPlaylistResult[] = [];
    const failed: Array<{ plexPlaylistId: string; error: string }> = [];
    const results: BulkImportPlexPlaylistItemResult[] = [];

    for (const plexPlaylistId of uniqueIds) {
      try {
        const res = await this.importPlexPlaylist(plexPlaylistId, signal);
        imported.push(res);
        results.push({
          plexPlaylistId,
          ok: true,
          playlist: res.playlist,
          totalTracks: res.totalTracks,
          matchedInCache: res.matchedInCache,
          unmatchedCount: res.unmatchedCount,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failed.push({ plexPlaylistId, error: message });
        results.push({
          plexPlaylistId,
          ok: false,
          error: message,
        });
      }
    }

    return { imported, failed, results };
  }

  async pullPlexPlaylist(
    playlistId: number,
    options: { overwrite?: boolean; signal?: AbortSignal } = {},
  ): Promise<ImportPlexPlaylistResult> {
    const existing = this.playlistRepo.getPlaylist(playlistId);
    if (!existing) {
      throw new PlaylistSyncError(`Playlist #${playlistId} not found.`, 404);
    }
    if (!existing.plexPlaylistId) {
      throw new PlaylistSyncError('This playlist is not linked to a Plex playlist.', 400);
    }
    if (existing.status === 'modified' && !options.overwrite) {
      throw new PlaylistSyncError(
        'This playlist has unsynced local changes. Confirm overwrite to refresh from Plex.',
        409,
        'LOCAL_CHANGES_CONFLICT',
      );
    }

    const { plexUrl, plexToken } = this.requirePlexConfig();

    let info;
    let items;
    try {
      info = await this.plexClient.getPlaylistDetails(
        plexUrl,
        plexToken,
        existing.plexPlaylistId,
        options.signal,
      );
      items = await this.plexClient.getPlaylistItems(
        plexUrl,
        plexToken,
        existing.plexPlaylistId,
        options.signal,
      );
    } catch (err) {
      if (err instanceof PlexClientError && err.statusCode === 404) {
        throw new PlaylistSyncError(
          'Linked playlist was not found on Plex (it may have been deleted).',
          404,
          'PLEX_NOT_FOUND',
        );
      }
      throw err;
    }

    const { tracks, matchedInCache, unmatchedCount } = this.mapPlexItemsToTracks(items);
    const syncedAt = new Date().toISOString();
    const updated = this.playlistRepo.replacePlaylistFromPlex(playlistId, {
      name: info.title,
      plexPlaylistId: existing.plexPlaylistId,
      plexSyncedAt: syncedAt,
      tracks,
    });

    if (!updated) {
      throw new PlaylistSyncError('Failed to reload playlist after refreshing from Plex.', 500);
    }

    return {
      playlist: updated,
      totalTracks: tracks.length,
      matchedInCache,
      unmatchedCount,
    };
  }

  async deletePlaylist(
    playlistId: number,
    options: { deleteFromPlex?: boolean; signal?: AbortSignal } = {},
  ): Promise<{ deleted: true; deletedFromPlex: boolean }> {
    const existing = this.playlistRepo.getPlaylistSummary(playlistId);
    if (!existing) {
      throw new PlaylistSyncError(`Playlist #${playlistId} not found.`, 404);
    }

    let deletedFromPlex = false;
    if (options.deleteFromPlex && existing.plexPlaylistId) {
      const { plexUrl, plexToken } = this.requirePlexConfig();
      try {
        await this.plexClient.deletePlaylist(
          plexUrl,
          plexToken,
          existing.plexPlaylistId,
          options.signal,
        );
        deletedFromPlex = true;
      } catch (err) {
        if (err instanceof PlexClientError && err.statusCode === 404) {
          deletedFromPlex = false;
        } else {
          throw err;
        }
      }
    }

    this.playlistRepo.deletePlaylist(playlistId);
    return { deleted: true, deletedFromPlex };
  }

  /**
   * Syncs a locally stored SQLite playlist to Plex Media Server.
   * - Creates a new Plex audio playlist (`POST /playlists`) using the first chunk,
   *   then appends remaining chunks via `PUT /playlists/{id}/items`.
   * - If the playlist was previously synced, updates the existing Plex playlist
   *   in place (falling back to creating a new one if deleted on Plex).
   */
  async syncPlaylistToPlex(playlistId: number, signal?: AbortSignal): Promise<PlaylistSyncResult> {
    const playlist = this.playlistRepo.getPlaylist(playlistId);
    if (!playlist) {
      throw new Error(`Playlist #${playlistId} not found.`);
    }
    if (playlist.tracks.length === 0) {
      throw new Error('Cannot sync an empty playlist to Plex.');
    }

    const settings = this.settingsRepo.getSettings();
    if (!settings.plexUrl || !settings.plexToken) {
      throw new Error('Configure Plex Server URL and Plex Token in Settings before syncing to Plex.');
    }

    let machineId = settings.plexMachineId;
    if (!machineId) {
      const identity = await this.plexClient.getIdentity(
        settings.plexUrl,
        settings.plexToken,
        signal,
      );
      machineId = identity.machineIdentifier;
      this.settingsRepo.setMachineId(machineId);
    }

    const ratingKeys = playlist.tracks.map((t) => t.ratingKey);
    const chunks = chunkArray(ratingKeys, this.chunkSize);

    let plexPlaylistId = playlist.plexPlaylistId;
    let createdNew = false;

    if (plexPlaylistId) {
      try {
        await this.plexClient.clearPlaylistItems(
          settings.plexUrl,
          settings.plexToken,
          plexPlaylistId,
          signal,
        );
        await this.plexClient.renamePlaylist(
          settings.plexUrl,
          settings.plexToken,
          plexPlaylistId,
          playlist.name,
          signal,
        );
        for (const chunk of chunks) {
          const uri = this.plexClient.buildMetadataUri(machineId, chunk);
          await this.plexClient.addItemsToPlaylist(
            settings.plexUrl,
            settings.plexToken,
            plexPlaylistId,
            uri,
            signal,
          );
        }
      } catch (err) {
        if (err instanceof PlexClientError && err.statusCode === 404) {
          // Existing playlist was deleted directly in Plex; recreate cleanly
          plexPlaylistId = null;
        } else {
          throw err;
        }
      }
    }

    if (!plexPlaylistId) {
      createdNew = true;
      const firstChunk = chunks[0]!;
      const firstUri = this.plexClient.buildMetadataUri(machineId, firstChunk);
      const created = await this.plexClient.createPlaylist(
        settings.plexUrl,
        settings.plexToken,
        playlist.name,
        firstUri,
        signal,
      );
      plexPlaylistId = created.plexPlaylistId;

      for (let i = 1; i < chunks.length; i += 1) {
        const chunkUri = this.plexClient.buildMetadataUri(machineId, chunks[i]!);
        await this.plexClient.addItemsToPlaylist(
          settings.plexUrl,
          settings.plexToken,
          plexPlaylistId,
          chunkUri,
          signal,
        );
      }
    }

    const syncedAt = new Date().toISOString();
    this.playlistRepo.updatePlaylist(playlistId, {
      status: 'synced',
      plexPlaylistId,
      plexSyncedAt: syncedAt,
    });

    const updated = this.playlistRepo.getPlaylist(playlistId);
    if (!updated) {
      throw new Error('Failed to reload playlist after Plex sync.');
    }

    return {
      playlist: updated,
      plexPlaylistId,
      createdNew,
      chunksSent: chunks.length,
      tracksSynced: ratingKeys.length,
    };
  }
}
