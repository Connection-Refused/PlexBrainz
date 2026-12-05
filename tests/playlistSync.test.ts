import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadEnvDefaults } from '../server/config.js';
import { AppDatabase } from '../server/db/database.js';
import { SettingsRepo } from '../server/db/settingsRepo.js';
import { TrackRepo } from '../server/db/trackRepo.js';
import { PlaylistRepo } from '../server/db/playlistRepo.js';
import { PlexClient } from '../server/services/plexClient.js';
import { PlaylistSyncError, PlaylistSyncService } from '../server/services/playlistSync.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Plex Playlist Sync Service', () => {
  it('creates a Plex audio playlist via POST /playlists and chunks remaining items via PUT /playlists/{id}/items', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const env = loadEnvDefaults({
        PLEX_URL: 'http://plex.local:32400',
        PLEX_TOKEN: 'plex-token-xyz',
      });
      const settingsRepo = new SettingsRepo(database, env);
      const playlistRepo = new PlaylistRepo(database);

      const playlist = playlistRepo.createPlaylist({
        name: 'Large Synth Chain',
        seedRatingKey: '101',
        targetLimit: 8,
      });

      for (let i = 1; i <= 8; i += 1) {
        playlistRepo.appendTrack(playlist.id, {
          ratingKey: String(100 + i),
          title: `Track ${i}`,
          artist: `Artist ${i}`,
          album: 'Album',
          durationMs: 200_000,
          thumb: null,
          matchScore: i === 1 ? null : 0.85,
          sourceSeedRatingKey: i === 1 ? null : String(100 + i - 1),
          candidateRank: i === 1 ? null : 1,
        });
      }

      const calls: Array<{ method: string; pathname: string; params: Record<string, string> }> = [];

      const mockFetch: typeof fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        const method = init?.method ?? 'GET';
        calls.push({
          method,
          pathname: url.pathname,
          params: Object.fromEntries(url.searchParams.entries()),
        });

        if (method === 'GET' && url.pathname === '/') {
          return jsonResponse({
            MediaContainer: {
              machineIdentifier: 'mach-999',
              friendlyName: 'Plex Box',
              version: '1.40.0',
            },
          });
        }

        if (method === 'POST' && url.pathname === '/playlists') {
          return jsonResponse({
            MediaContainer: {
              Metadata: [{ ratingKey: 'pl-555', title: 'Large Synth Chain' }],
            },
          });
        }

        if (method === 'PUT' && url.pathname === '/playlists/pl-555/items') {
          return jsonResponse({ MediaContainer: { size: 1 } });
        }

        return new Response('Unexpected request', { status: 500 });
      };

      const plexClient = new PlexClient({ fetchFn: mockFetch });
      const syncService = new PlaylistSyncService(settingsRepo, playlistRepo, plexClient, {
        chunkSize: 3,
      });

      const result = await syncService.syncPlaylistToPlex(playlist.id);

      assert.equal(result.createdNew, true);
      assert.equal(result.plexPlaylistId, 'pl-555');
      assert.equal(result.chunksSent, 3);
      assert.equal(result.tracksSynced, 8);
      assert.equal(result.playlist.status, 'synced');
      assert.ok(result.playlist.plexSyncedAt);

      // Verify exact HTTP call sequence: GET / -> POST /playlists (3 keys) -> PUT items (3 keys) -> PUT items (2 keys)
      assert.equal(calls.length, 4);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.pathname, '/');

      assert.equal(calls[1]?.method, 'POST');
      assert.equal(calls[1]?.pathname, '/playlists');
      assert.equal(calls[1]?.params.type, 'audio');
      assert.equal(calls[1]?.params.smart, '0');
      assert.equal(calls[1]?.params.title, 'Large Synth Chain');
      assert.equal(
        calls[1]?.params.uri,
        'server://mach-999/com.plexapp.plugins.library/library/metadata/101,102,103',
      );

      assert.equal(calls[2]?.method, 'PUT');
      assert.equal(calls[2]?.pathname, '/playlists/pl-555/items');
      assert.equal(
        calls[2]?.params.uri,
        'server://mach-999/com.plexapp.plugins.library/library/metadata/104,105,106',
      );

      assert.equal(calls[3]?.method, 'PUT');
      assert.equal(calls[3]?.pathname, '/playlists/pl-555/items');
      assert.equal(
        calls[3]?.params.uri,
        'server://mach-999/com.plexapp.plugins.library/library/metadata/107,108',
      );
    } finally {
      database.close();
    }
  });

  it('re-syncs an edited playlist in place and recreates it if Plex returns 404', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const env = loadEnvDefaults({
        PLEX_URL: 'http://plex.local:32400',
        PLEX_TOKEN: 'plex-token-xyz',
      });
      const settingsRepo = new SettingsRepo(database, env);
      settingsRepo.setMachineId('mach-existing');
      const playlistRepo = new PlaylistRepo(database);

      const playlist = playlistRepo.createPlaylist({
        name: 'Edited Playlist',
        seedRatingKey: '1',
        targetLimit: 2,
        status: 'modified',
      });
      playlistRepo.updatePlaylist(playlist.id, { plexPlaylistId: 'pl-old' });
      playlistRepo.appendTrack(playlist.id, {
        ratingKey: '1',
        title: 'First',
        artist: 'A',
        album: 'X',
        durationMs: 120_000,
        thumb: null,
        matchScore: null,
        sourceSeedRatingKey: null,
        candidateRank: null,
      });
      playlistRepo.appendTrack(playlist.id, {
        ratingKey: '2',
        title: 'Second',
        artist: 'B',
        album: 'Y',
        durationMs: 120_000,
        thumb: null,
        matchScore: 0.9,
        sourceSeedRatingKey: '1',
        candidateRank: 1,
      });

      const calls: string[] = [];
      let simulateDeletedOnPlex = false;

      const mockFetch: typeof fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${url.pathname}`);

        if (method === 'DELETE' && url.pathname === '/playlists/pl-old/items') {
          if (simulateDeletedOnPlex) {
            return new Response('Not Found', { status: 404 });
          }
          return jsonResponse({});
        }
        if (method === 'PUT' && url.pathname === '/playlists/pl-old') {
          return jsonResponse({});
        }
        if (method === 'PUT' && url.pathname === '/playlists/pl-old/items') {
          return jsonResponse({});
        }
        if (method === 'POST' && url.pathname === '/playlists') {
          return jsonResponse({
            MediaContainer: { Metadata: [{ ratingKey: 'pl-recreated' }] },
          });
        }
        return new Response('Unexpected', { status: 500 });
      };

      const syncService = new PlaylistSyncService(
        settingsRepo,
        playlistRepo,
        new PlexClient({ fetchFn: mockFetch }),
        { chunkSize: 10 },
      );

      // Pass 1: In-place update
      const updated = await syncService.syncPlaylistToPlex(playlist.id);
      assert.equal(updated.createdNew, false);
      assert.equal(updated.plexPlaylistId, 'pl-old');
      assert.deepEqual(calls, [
        'DELETE /playlists/pl-old/items',
        'PUT /playlists/pl-old',
        'PUT /playlists/pl-old/items',
      ]);

      // Pass 2: Simulate playlist deleted on Plex server -> auto-recreates cleanly
      calls.length = 0;
      simulateDeletedOnPlex = true;
      const recreated = await syncService.syncPlaylistToPlex(playlist.id);
      assert.equal(recreated.createdNew, true);
      assert.equal(recreated.plexPlaylistId, 'pl-recreated');
      assert.deepEqual(calls, ['DELETE /playlists/pl-old/items', 'POST /playlists']);
    } finally {
      database.close();
    }
  });

  it('lists, imports, and pulls existing Plex audio playlists with local cache matching and conflict checks', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const env = loadEnvDefaults({
        PLEX_URL: 'http://plex.local:32400',
        PLEX_TOKEN: 'plex-token-xyz',
      });
      const settingsRepo = new SettingsRepo(database, env);
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);

      // Seed one cached track in SQLite; another track in the Plex playlist will be uncached
      trackRepo.syncLibrarySnapshot([
        {
          ratingKey: '101',
          sectionId: '1',
          title: 'Cached Title',
          artist: 'Cached Artist',
          albumArtist: 'Cached Artist',
          album: 'Cached Album',
          durationMs: 210_000,
          trackNumber: 1,
          discNumber: 1,
          year: 2020,
          thumb: '/library/metadata/101/thumb/1',
          mbid: null,
          artistMbid: null,
          genres: [],
          styles: [],
          moods: [],
        },
      ]);

      let plexPlaylistTitle = 'Roadtrip Mix';
      let plexPlaylistTracks = [
        {
          ratingKey: '101',
          title: 'Plex Title 101',
          grandparentTitle: 'Plex Artist 101',
          parentTitle: 'Plex Album 101',
          duration: 210_000,
          thumb: '/thumb/101',
        },
        {
          ratingKey: '999',
          title: 'Uncached Track',
          grandparentTitle: 'Remote Artist',
          parentTitle: 'Remote Album',
          duration: 185_000,
          thumb: '/thumb/999',
        },
      ];

      const mockFetch: typeof fetch = async (input) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());

        if (url.pathname === '/playlists') {
          return jsonResponse({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: 'pl-10',
                  title: plexPlaylistTitle,
                  playlistType: 'audio',
                  smart: 0,
                  leafCount: plexPlaylistTracks.length,
                  duration: 395_000,
                  updatedAt: 1700000000,
                },
                {
                  ratingKey: 'pl-smart',
                  title: 'Recently Added Smart',
                  playlistType: 'audio',
                  smart: 1,
                  leafCount: 50,
                  duration: 900_000,
                },
              ],
            },
          });
        }

        if (url.pathname === '/playlists/pl-10') {
          return jsonResponse({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: 'pl-10',
                  title: plexPlaylistTitle,
                  playlistType: 'audio',
                  smart: 0,
                  leafCount: plexPlaylistTracks.length,
                },
              ],
            },
          });
        }

        if (url.pathname === '/playlists/pl-smart') {
          return jsonResponse({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: 'pl-smart',
                  title: 'Recently Added Smart',
                  playlistType: 'audio',
                  smart: 1,
                  leafCount: 50,
                },
              ],
            },
          });
        }

        if (url.pathname === '/playlists/pl-10/items') {
          return jsonResponse({
            MediaContainer: {
              totalSize: plexPlaylistTracks.length,
              Metadata: plexPlaylistTracks,
            },
          });
        }

        return new Response('Not Found', { status: 404 });
      };

      const syncService = new PlaylistSyncService(
        settingsRepo,
        playlistRepo,
        new PlexClient({ fetchFn: mockFetch }),
        { trackRepo },
      );

      // 1. List Plex playlists
      const listed = await syncService.listPlexPlaylists();
      assert.equal(listed.length, 2);
      assert.equal(listed[0]?.plexPlaylistId, 'pl-10');
      assert.equal(listed[0]?.localPlaylistId, null);
      assert.equal(listed[1]?.smart, true);

      // 2. Reject smart playlist import
      await assert.rejects(
        () => syncService.importPlexPlaylist('pl-smart'),
        (err: unknown) => err instanceof PlaylistSyncError && err.statusCode === 400,
      );

      // 3. Import regular playlist
      const imported = await syncService.importPlexPlaylist('pl-10');
      assert.equal(imported.totalTracks, 2);
      assert.equal(imported.matchedInCache, 1);
      assert.equal(imported.unmatchedCount, 1);
      assert.equal(imported.playlist.status, 'synced');
      assert.equal(imported.playlist.plexPlaylistId, 'pl-10');
      assert.equal(imported.playlist.seedRatingKey, null);
      assert.equal(imported.playlist.tracks[0]?.title, 'Cached Title');
      assert.equal(imported.playlist.tracks[1]?.title, 'Uncached Track');

      // 4. Reject duplicate import
      await assert.rejects(
        () => syncService.importPlexPlaylist('pl-10'),
        (err: unknown) => err instanceof PlaylistSyncError && err.statusCode === 409,
      );

      // 5. Modify locally, then pull -> 409 conflict without overwrite, succeeds with overwrite
      playlistRepo.updatePlaylist(imported.playlist.id, { name: 'Local Rename' });
      await assert.rejects(
        () => syncService.pullPlexPlaylist(imported.playlist.id, { overwrite: false }),
        (err: unknown) =>
          err instanceof PlaylistSyncError &&
          err.statusCode === 409 &&
          err.code === 'LOCAL_CHANGES_CONFLICT',
      );

      plexPlaylistTitle = 'Roadtrip Mix v2';
      plexPlaylistTracks = [plexPlaylistTracks[0]!];
      const pulled = await syncService.pullPlexPlaylist(imported.playlist.id, { overwrite: true });
      assert.equal(pulled.playlist.name, 'Roadtrip Mix v2');
      assert.equal(pulled.playlist.status, 'synced');
      assert.equal(pulled.playlist.tracks.length, 1);
    } finally {
      database.close();
    }
  });

  it('deletes a playlist locally or from both PlexBrainz and Plex (handling 404 on Plex)', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const env = loadEnvDefaults({
        PLEX_URL: 'http://plex.local:32400',
        PLEX_TOKEN: 'plex-token-xyz',
      });
      const settingsRepo = new SettingsRepo(database, env);
      const playlistRepo = new PlaylistRepo(database);

      const deletedCalls: string[] = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        if (init?.method === 'DELETE' && url.pathname === '/playlists/pl-1') {
          deletedCalls.push(url.pathname);
          return jsonResponse({});
        }
        if (init?.method === 'DELETE' && url.pathname === '/playlists/pl-missing') {
          deletedCalls.push(url.pathname);
          return new Response('Not Found', { status: 404 });
        }
        return new Response('Unexpected', { status: 500 });
      };

      const syncService = new PlaylistSyncService(
        settingsRepo,
        playlistRepo,
        new PlexClient({ fetchFn: mockFetch }),
      );

      // 1. Local-only delete even when linked to Plex
      const p1 = playlistRepo.createImportedPlaylist({
        name: 'Keep On Plex',
        plexPlaylistId: 'pl-keep',
        plexSyncedAt: new Date().toISOString(),
        tracks: [],
      });
      const res1 = await syncService.deletePlaylist(p1.id, { deleteFromPlex: false });
      assert.deepEqual(res1, { deleted: true, deletedFromPlex: false });
      assert.equal(playlistRepo.getPlaylistSummary(p1.id), null);
      assert.equal(deletedCalls.length, 0);

      // 2. Delete from both local and Plex
      const p2 = playlistRepo.createImportedPlaylist({
        name: 'Delete Everywhere',
        plexPlaylistId: 'pl-1',
        plexSyncedAt: new Date().toISOString(),
        tracks: [],
      });
      const res2 = await syncService.deletePlaylist(p2.id, { deleteFromPlex: true });
      assert.deepEqual(res2, { deleted: true, deletedFromPlex: true });
      assert.equal(playlistRepo.getPlaylistSummary(p2.id), null);
      assert.deepEqual(deletedCalls, ['/playlists/pl-1']);

      // 3. Delete when Plex already returns 404 -> still deletes locally cleanly
      const p3 = playlistRepo.createImportedPlaylist({
        name: 'Already Gone On Plex',
        plexPlaylistId: 'pl-missing',
        plexSyncedAt: new Date().toISOString(),
        tracks: [],
      });
      const res3 = await syncService.deletePlaylist(p3.id, { deleteFromPlex: true });
      assert.deepEqual(res3, { deleted: true, deletedFromPlex: false });
      assert.equal(playlistRepo.getPlaylistSummary(p3.id), null);
    } finally {
      database.close();
    }
  });

  it('bulk imports multiple Plex playlists and reports per-item failures without aborting the batch', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const env = loadEnvDefaults({
        PLEX_URL: 'http://plex.local:32400',
        PLEX_TOKEN: 'plex-token-xyz',
      });
      const settingsRepo = new SettingsRepo(database, env);
      const playlistRepo = new PlaylistRepo(database);

      const mockFetch: typeof fetch = async (input) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        if (url.pathname === '/playlists/pl-a') {
          return jsonResponse({
            MediaContainer: {
              Metadata: [{ ratingKey: 'pl-a', title: 'Alpha Mix', playlistType: 'audio', smart: 0 }],
            },
          });
        }
        if (url.pathname === '/playlists/pl-a/items') {
          return jsonResponse({
            MediaContainer: {
              totalSize: 1,
              Metadata: [{ ratingKey: '1', title: 'Track 1', grandparentTitle: 'Artist 1' }],
            },
          });
        }
        if (url.pathname === '/playlists/pl-smart') {
          return jsonResponse({
            MediaContainer: {
              Metadata: [{ ratingKey: 'pl-smart', title: 'Smart Mix', playlistType: 'audio', smart: 1 }],
            },
          });
        }
        if (url.pathname === '/playlists/pl-b') {
          return jsonResponse({
            MediaContainer: {
              Metadata: [{ ratingKey: 'pl-b', title: 'Beta Mix', playlistType: 'audio', smart: 0 }],
            },
          });
        }
        if (url.pathname === '/playlists/pl-b/items') {
          return jsonResponse({
            MediaContainer: {
              totalSize: 1,
              Metadata: [{ ratingKey: '2', title: 'Track 2', grandparentTitle: 'Artist 2' }],
            },
          });
        }
        return new Response('Not Found', { status: 404 });
      };

      const syncService = new PlaylistSyncService(
        settingsRepo,
        playlistRepo,
        new PlexClient({ fetchFn: mockFetch }),
      );

      const batch = await syncService.importPlexPlaylists(['pl-a', 'pl-smart', 'pl-b', 'pl-a']);
      assert.equal(batch.imported.length, 2);
      assert.equal(batch.failed.length, 1);
      assert.equal(batch.failed[0]?.plexPlaylistId, 'pl-smart');
      assert.equal(batch.imported[0]?.playlist.name, 'Alpha Mix');
      assert.equal(batch.imported[1]?.playlist.name, 'Beta Mix');
    } finally {
      database.close();
    }
  });
});
