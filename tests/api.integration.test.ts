import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp, type AppInstance } from '../server/app.js';
import type { PlaylistDetail } from '../shared/types.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('PlexBrainz HTTP API Integration', () => {
  let instance: AppInstance;
  let server: Server;
  let baseUrl: string;
  const plexPlaylistSyncCalls: string[] = [];

  before(async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = init?.method ?? 'GET';

      // Mock Plex server endpoints
      if (url.hostname === 'plex.mock') {
        if (method === 'GET' && url.pathname === '/') {
          return jsonResponse({
            MediaContainer: {
              machineIdentifier: 'mock-machine-id',
              friendlyName: 'Mock Plex Server',
              version: '1.41.1',
            },
          });
        }
        if (method === 'GET' && url.pathname === '/library/sections') {
          return jsonResponse({
            MediaContainer: {
              Directory: [{ key: '4', title: 'Lossless Music', type: 'artist', uuid: 'u4' }],
            },
          });
        }
        if (method === 'GET' && url.pathname === '/library/sections/4/all') {
          return jsonResponse({
            MediaContainer: {
              totalSize: 4,
              size: 4,
              Metadata: [
                {
                  ratingKey: '10',
                  title: 'Midnight City',
                  grandparentTitle: 'M83',
                  parentTitle: "Hurry Up, We're Dreaming",
                  duration: 243000,
                  thumb: '/library/metadata/10/thumb/1',
                  Guid: [{ id: 'mbid://11111111-1111-1111-1111-111111111110' }],
                },
                {
                  ratingKey: '20',
                  title: 'Nightcall',
                  grandparentTitle: 'Kavinsky',
                  parentTitle: 'OutRun',
                  duration: 258000,
                  thumb: '/library/metadata/20/thumb/1',
                  Guid: [{ id: 'mbid://22222222-2222-2222-2222-222222222220' }],
                },
                {
                  ratingKey: '30',
                  title: 'A Real Hero',
                  grandparentTitle: 'College',
                  parentTitle: 'Drive OST',
                  duration: 267000,
                  Guid: [{ id: 'mbid://33333333-3333-3333-3333-333333333330' }],
                },
                {
                  ratingKey: '40',
                  title: 'Oblivion',
                  grandparentTitle: 'Grimes',
                  parentTitle: 'Visions',
                  duration: 251000,
                },
              ],
            },
          });
        }
        if (method === 'GET' && url.pathname.includes('/thumb/')) {
          return new Response(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]), {
            status: 200,
            headers: { 'content-type': 'image/png' },
          });
        }
        if (method === 'POST' && url.pathname === '/playlists') {
          plexPlaylistSyncCalls.push(`${method} ${url.pathname}?${url.searchParams.toString()}`);
          return jsonResponse({
            MediaContainer: { Metadata: [{ ratingKey: 'plex-pl-900' }] },
          });
        }
        if (method === 'PUT' && url.pathname.startsWith('/playlists/plex-pl-900')) {
          plexPlaylistSyncCalls.push(`${method} ${url.pathname}?${url.searchParams.toString()}`);
          return jsonResponse({});
        }
        if (method === 'DELETE' && url.pathname === '/playlists/plex-pl-900/items') {
          plexPlaylistSyncCalls.push(`${method} ${url.pathname}`);
          return jsonResponse({});
        }
        if (method === 'GET' && url.pathname === '/playlists') {
          return jsonResponse({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: 'plex-existing-42',
                  title: 'Late Night Synth',
                  playlistType: 'audio',
                  smart: 0,
                  leafCount: 2,
                  duration: 500_000,
                },
              ],
            },
          });
        }
        if (method === 'GET' && url.pathname === '/playlists/plex-existing-42') {
          return jsonResponse({
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: 'plex-existing-42',
                  title: 'Late Night Synth',
                  playlistType: 'audio',
                  smart: 0,
                  leafCount: 2,
                },
              ],
            },
          });
        }
        if (method === 'GET' && url.pathname === '/playlists/plex-existing-42/items') {
          return jsonResponse({
            MediaContainer: {
              totalSize: 2,
              Metadata: [
                { ratingKey: '10', title: 'Midnight City', grandparentTitle: 'M83', duration: 244000 },
                { ratingKey: '20', title: 'Nightcall', grandparentTitle: 'Kavinsky', duration: 256000 },
              ],
            },
          });
        }
        if (
          (method === 'PUT' || method === 'DELETE') &&
          url.pathname.startsWith('/playlists/plex-existing-42')
        ) {
          if (method === 'DELETE' && url.pathname === '/playlists/plex-existing-42') {
            plexPlaylistSyncCalls.push('DELETE /playlists/plex-existing-42');
          }
          return jsonResponse({});
        }
      }

      // Mock ListenBrainz Labs API
      if (url.hostname === 'labs.api.listenbrainz.org' && url.pathname === '/similar-recordings/json') {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '[]') as Array<{
          recording_mbids?: string[];
        }>;
        const mbid = body[0]?.recording_mbids?.[0];
        if (mbid === '11111111-1111-1111-1111-111111111110') {
          return jsonResponse([
            {
              recording_mbid: '99999999-9999-9999-9999-999999999999',
              recording_name: 'Unavailable Track',
              artist_credit_name: 'Unknown',
              score: 500,
            },
            {
              recording_mbid: '22222222-2222-2222-2222-222222222220',
              recording_name: 'Nightcall',
              artist_credit_name: 'Kavinsky',
              score: 460,
            },
          ]);
        }
        if (mbid === '22222222-2222-2222-2222-222222222220') {
          return jsonResponse([
            {
              recording_mbid: '11111111-1111-1111-1111-111111111110',
              recording_name: 'Midnight City',
              artist_credit_name: 'M83',
              score: 475,
            },
            {
              recording_mbid: '33333333-3333-3333-3333-333333333330',
              recording_name: 'A Real Hero',
              artist_credit_name: 'College',
              score: 440,
            },
          ]);
        }
        return jsonResponse([]);
      }

      return new Response('Unhandled mock URL: ' + url.toString(), { status: 500 });
    };

    instance = createApp({
      dbPath: ':memory:',
      fetchFn: mockFetch,
      chainRequestDelayMs: 0,
      playlistSyncChunkSize: 2,
      envDefaults: {
        plexUrl: '',
        plexToken: '',
        syncIntervalMinutes: 60,
      },
    });

    await new Promise<void>((resolve) => {
      server = instance.app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    instance.close();
  });

  it('completes full flow: configure settings, sync Plex library, chain playlist, edit locally, and sync to Plex', async () => {
    // 1. Validate bad URL rejected on PUT /api/settings
    const badRes = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plexUrl: 'not-a-url' }),
    });
    assert.equal(badRes.status, 400);

    // 2. Save valid settings & confirm secrets are never echoed back raw
    const saveRes = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        plexUrl: 'http://plex.mock:32400/',
        plexToken: 'my-secret-token',
        syncIntervalMinutes: 120,
        defaultArtistCooldown: 3,
        defaultDiscoveryBias: 0.5,
        defaultSimilarLimit: 80,
      }),
    });
    assert.equal(saveRes.status, 200);
    const savedData = (await saveRes.json()) as {
      settings: Record<string, unknown>;
    };
    assert.equal(savedData.settings.plexUrl, 'http://plex.mock:32400');
    assert.equal(savedData.settings.hasPlexToken, true);
    assert.equal(savedData.settings.syncIntervalMinutes, 120);
    assert.equal(savedData.settings.defaultArtistCooldown, 3);
    assert.equal(savedData.settings.defaultDiscoveryBias, 0.5);
    assert.equal(savedData.settings.defaultSimilarLimit, 80);
    assert.equal('plexToken' in savedData.settings, false);

    // 3. Test Plex connection endpoint
    const testRes = await fetch(`${baseUrl}/api/settings/test-plex`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(testRes.status, 200);
    const testBody = (await testRes.json()) as {
      ok: boolean;
      friendlyName: string;
      sections: Array<{ key: string }>;
    };
    assert.equal(testBody.ok, true);
    assert.equal(testBody.friendlyName, 'Mock Plex Server');
    assert.equal(testBody.sections[0]?.key, '4');

    // 4. Sync Plex library into SQLite
    const syncRes = await fetch(`${baseUrl}/api/library/sync`, { method: 'POST' });
    assert.equal(syncRes.status, 200);
    const syncBody = (await syncRes.json()) as { run: { tracksSynced: number }; status: { totalTracks: number } };
    assert.equal(syncBody.run.tracksSynced, 4);
    assert.equal(syncBody.status.totalTracks, 4);

    // 5. Search cached tracks & verify artwork proxy
    const searchRes = await fetch(`${baseUrl}/api/library/tracks?q=Midnight`);
    assert.equal(searchRes.status, 200);
    const searchBody = (await searchRes.json()) as { tracks: Array<{ ratingKey: string }> };
    assert.equal(searchBody.tracks.length, 1);
    assert.equal(searchBody.tracks[0]?.ratingKey, '10');

    const artRes = await fetch(`${baseUrl}/api/library/art/10`);
    assert.equal(artRes.status, 200);
    assert.equal(artRes.headers.get('content-type'), 'image/png');

    // 5b. Library filter options endpoint returns available metadata
    const filtersRes = await fetch(`${baseUrl}/api/library/filters`);
    assert.equal(filtersRes.status, 200);
    const filtersBody = (await filtersRes.json()) as {
      filters: { genres: string[]; styles: string[]; moods: string[]; yearMin: number | null; yearMax: number | null };
    };
    assert.ok(Array.isArray(filtersBody.filters.genres));
    assert.ok(Array.isArray(filtersBody.filters.styles));
    assert.ok(Array.isArray(filtersBody.filters.moods));

    // 5c. Invalid chaining controls are rejected with 400
    const badChainRes = await fetch(`${baseUrl}/api/playlists/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        seedRatingKey: '10',
        limit: 3,
        artistCooldown: -1,
      }),
    });
    assert.equal(badChainRes.status, 400);

    // 6. Generate sequential playlist via JSON endpoint with explicit chaining controls
    const genRes = await fetch(`${baseUrl}/api/playlists/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        seedRatingKey: '10',
        limit: 3,
        name: 'Synthwave Night',
        artistCooldown: 0,
        discoveryBias: 0,
        similarLimit: 100,
      }),
    });
    assert.equal(genRes.status, 201);
    const genBody = (await genRes.json()) as { playlist: PlaylistDetail; stopReason: string };
    assert.equal(genBody.stopReason, 'limit_reached');
    assert.deepEqual(
      genBody.playlist.tracks.map((t) => t.ratingKey),
      ['10', '20', '30'],
    );
    const playlistId = genBody.playlist.id;

    // 6a. Generate a separate 2-track playlist from '20' to test per-track swap via HTTP API
    const swapGenRes = await fetch(`${baseUrl}/api/playlists/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        seedRatingKey: '20',
        limit: 2,
        artistCooldown: 0,
        discoveryBias: 0,
      }),
    });
    assert.equal(swapGenRes.status, 201);
    const swapGenBody = (await swapGenRes.json()) as { playlist: PlaylistDetail };
    const swapPlaylistId = swapGenBody.playlist.id;
    const swapTrackId = swapGenBody.playlist.tracks[1]!.id;

    const swapRes = await fetch(`${baseUrl}/api/playlists/${swapPlaylistId}/tracks/${swapTrackId}/swap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(swapRes.status, 200);
    const swapBody = (await swapRes.json()) as {
      playlist: PlaylistDetail;
      previousTrack: { ratingKey: string };
      swappedTrack: { ratingKey: string; candidateRank: number };
    };
    assert.equal(swapBody.previousTrack.ratingKey, '10');
    assert.equal(swapBody.swappedTrack.ratingKey, '30');
    assert.equal(swapBody.swappedTrack.candidateRank, 2);

    const swapExhaustedRes = await fetch(
      `${baseUrl}/api/playlists/${swapPlaylistId}/tracks/${swapTrackId}/swap`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    assert.equal(swapExhaustedRes.status, 409);

    // 6b. Playlist context tags endpoint returns genres/styles/moods for tracks in the playlist
    const tagsRes = await fetch(`${baseUrl}/api/playlists/${playlistId}/tags`);
    assert.equal(tagsRes.status, 200);
    const tagsBody = (await tagsRes.json()) as {
      tags: { genres: string[]; styles: string[]; moods: string[] };
    };
    assert.ok(Array.isArray(tagsBody.tags.genres));
    assert.ok(Array.isArray(tagsBody.tags.styles));
    assert.ok(Array.isArray(tagsBody.tags.moods));

    // 7. Also verify SSE streaming generation endpoint works cleanly (and multi-seed blend via API)
    const sseRes = await fetch(`${baseUrl}/api/playlists/generate?stream=1`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({ seedRatingKey: '10', limit: 2 }),
    });
    assert.equal(sseRes.status, 200);
    const sseText = await sseRes.text();
    assert.ok(sseText.includes('event: progress'));
    assert.ok(sseText.includes('event: done'));

    const multiSeedRes = await fetch(`${baseUrl}/api/playlists/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        seedRatingKeys: ['10', '20'],
        seedMode: 'blend',
        limit: 3,
        artistCooldown: 0,
      }),
    });
    assert.equal(multiSeedRes.status, 201);
    const multiBody = (await multiSeedRes.json()) as { playlist: PlaylistDetail };
    assert.deepEqual(multiBody.playlist.seedRatingKeys, ['10', '20']);
    assert.equal(multiBody.playlist.seedMode, 'blend');
    assert.deepEqual(
      multiBody.playlist.tracks.map((t) => t.ratingKey),
      ['10', '20', '30'],
    );

    const invalidLimitRes = await fetch(`${baseUrl}/api/playlists/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        seedRatingKeys: ['10', '20', '30'],
        limit: 2,
      }),
    });
    assert.equal(invalidLimitRes.status, 400);

    // 8. Edit local playlist: add manual track, reject duplicate (409), reorder, rename
    const addRes = await fetch(`${baseUrl}/api/playlists/${playlistId}/tracks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ratingKey: '40' }),
    });
    assert.equal(addRes.status, 201);
    const afterAdd = ((await addRes.json()) as { playlist: PlaylistDetail }).playlist;
    assert.equal(afterAdd.tracks.length, 4);

    const dupRes = await fetch(`${baseUrl}/api/playlists/${playlistId}/tracks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ratingKey: '40' }),
    });
    assert.equal(dupRes.status, 409);

    // Reverse first two tracks
    const trackIds = afterAdd.tracks.map((t) => t.id);
    const swapped = [trackIds[1]!, trackIds[0]!, trackIds[2]!, trackIds[3]!];
    const reorderRes = await fetch(`${baseUrl}/api/playlists/${playlistId}/reorder`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderedTrackIds: swapped }),
    });
    assert.equal(reorderRes.status, 200);
    const reordered = ((await reorderRes.json()) as { playlist: PlaylistDetail }).playlist;
    assert.deepEqual(
      reordered.tracks.map((t) => t.ratingKey),
      ['20', '10', '30', '40'],
    );

    const renameRes = await fetch(`${baseUrl}/api/playlists/${playlistId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Drive & Dreaming' }),
    });
    assert.equal(renameRes.status, 200);

    // 9. Sync local SQLite playlist to Plex (chunkSize = 2 -> 2 chunks!)
    const plexSyncRes = await fetch(`${baseUrl}/api/playlists/${playlistId}/sync`, {
      method: 'POST',
    });
    assert.equal(plexSyncRes.status, 200);
    const plexSyncBody = (await plexSyncRes.json()) as {
      playlist: PlaylistDetail;
      plexPlaylistId: string;
      chunksSent: number;
      tracksSynced: number;
    };
    assert.equal(plexSyncBody.plexPlaylistId, 'plex-pl-900');
    assert.equal(plexSyncBody.chunksSent, 2);
    assert.equal(plexSyncBody.tracksSynced, 4);
    assert.equal(plexSyncBody.playlist.status, 'synced');
    assert.equal(plexPlaylistSyncCalls.length, 2);

    // 10. Discover, import, edit, sync back in place, and pull an existing Plex playlist
    const plexListRes = await fetch(`${baseUrl}/api/playlists/plex`);
    assert.equal(plexListRes.status, 200);
    const plexListBody = (await plexListRes.json()) as {
      playlists: Array<{ plexPlaylistId: string; title: string; localPlaylistId: number | null }>;
    };
    assert.equal(plexListBody.playlists.length, 1);
    assert.equal(plexListBody.playlists[0]?.plexPlaylistId, 'plex-existing-42');
    assert.equal(plexListBody.playlists[0]?.localPlaylistId, null);

    const importRes = await fetch(`${baseUrl}/api/playlists/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plexPlaylistId: 'plex-existing-42' }),
    });
    assert.equal(importRes.status, 201);
    const importBody = (await importRes.json()) as {
      playlist: PlaylistDetail;
      totalTracks: number;
      matchedInCache: number;
    };
    assert.equal(importBody.totalTracks, 2);
    assert.equal(importBody.matchedInCache, 2);
    assert.equal(importBody.playlist.plexPlaylistId, 'plex-existing-42');
    assert.equal(importBody.playlist.status, 'synced');

    const importedId = importBody.playlist.id;

    // Add a track to the imported playlist -> status becomes modified
    const addToImportedRes = await fetch(`${baseUrl}/api/playlists/${importedId}/tracks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ratingKey: '30' }),
    });
    assert.equal(addToImportedRes.status, 201);
    const modifiedImported = ((await addToImportedRes.json()) as { playlist: PlaylistDetail }).playlist;
    assert.equal(modifiedImported.status, 'modified');

    // Pulling without overwrite returns 409 conflict
    const pullConflictRes = await fetch(`${baseUrl}/api/playlists/${importedId}/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ overwrite: false }),
    });
    assert.equal(pullConflictRes.status, 409);

    // Syncing back to Plex updates in place
    const syncImportedRes = await fetch(`${baseUrl}/api/playlists/${importedId}/sync`, {
      method: 'POST',
    });
    assert.equal(syncImportedRes.status, 200);
    const syncedImported = (await syncImportedRes.json()) as {
      playlist: PlaylistDetail;
      createdNew: boolean;
    };
    assert.equal(syncedImported.createdNew, false);
    assert.equal(syncedImported.playlist.status, 'synced');

    // Pulling when synced succeeds cleanly
    const pullOkRes = await fetch(`${baseUrl}/api/playlists/${importedId}/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(pullOkRes.status, 200);
    const pulledBody = (await pullOkRes.json()) as { playlist: PlaylistDetail };
    assert.equal(pulledBody.playlist.tracks.length, 2);

    // Continue chaining on the imported synced playlist -> adds track 30 and marks modified
    const continueRes = await fetch(`${baseUrl}/api/playlists/${importedId}/continue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ additionalTracks: 1 }),
    });
    assert.equal(continueRes.status, 200);
    const continueBody = (await continueRes.json()) as {
      playlist: PlaylistDetail;
      stopReason: string;
    };
    assert.equal(continueBody.stopReason, 'limit_reached');
    assert.equal(continueBody.playlist.tracks.length, 3);
    assert.equal(continueBody.playlist.status, 'modified');

    // Validation error when neither additionalTracks nor targetLimit is provided
    const badContinueRes = await fetch(`${baseUrl}/api/playlists/${importedId}/continue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(badContinueRes.status, 400);

    // 11. Delete imported playlist from both PlexBrainz and Plex
    const deleteBothRes = await fetch(`${baseUrl}/api/playlists/${importedId}?deleteFromPlex=1`, {
      method: 'DELETE',
    });
    assert.equal(deleteBothRes.status, 200);
    const deleteBothBody = (await deleteBothRes.json()) as {
      deleted: boolean;
      deletedFromPlex: boolean;
    };
    assert.equal(deleteBothBody.deleted, true);
    assert.equal(deleteBothBody.deletedFromPlex, true);
    assert.ok(plexPlaylistSyncCalls.includes('DELETE /playlists/plex-existing-42'));
  });
});
