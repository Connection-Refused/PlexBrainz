import type { SettingsRepo } from '../db/settingsRepo.js';
import type { PlaylistRepo } from '../db/playlistRepo.js';
import { PlexClient, PlexClientError } from './plexClient.js';
import type { PlaylistDetail } from '../../shared/types.js';

export interface PlaylistSyncOptions {
  /** Max ratingKeys sent per Plex API request URI (keeps URL query lengths safe) */
  chunkSize?: number;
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

  constructor(
    private readonly settingsRepo: SettingsRepo,
    private readonly playlistRepo: PlaylistRepo,
    private readonly plexClient: PlexClient,
    options: PlaylistSyncOptions = {},
  ) {
    this.chunkSize = Math.max(1, options.chunkSize ?? 50);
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
