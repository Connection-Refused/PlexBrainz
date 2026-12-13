import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.js';

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Issues #3, #7, and #8: Plex OAuth, Missing Tracks & Lidarr, and Living Playlists', () => {
  let server: http.Server | undefined;
  let closeApp: (() => void) | undefined;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
    if (closeApp) {
      closeApp();
      closeApp = undefined;
    }
  });

  it('supports Plex OAuth PIN start, polling, server discovery, and saving machineId (#3)', async () => {
    let pinCheckedCount = 0;
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url === 'https://plex.tv/api/v2/pins?strong=true' && init?.method === 'POST') {
        return createJsonResponse({
          id: 98765,
          code: 'ABCD',
          expiresAt: '2026-12-14T00:00:00Z',
        });
      }

      if (url === 'https://plex.tv/api/v2/pins/98765') {
        pinCheckedCount += 1;
        if (pinCheckedCount === 1) {
          return createJsonResponse({
            id: 98765,
            code: 'ABCD',
            authToken: null,
            expiresAt: '2026-12-14T00:00:00Z',
          });
        }
        return createJsonResponse({
          id: 98765,
          code: 'ABCD',
          authToken: 'plex-oauth-secret-token',
          expiresAt: '2026-12-14T00:00:00Z',
        });
      }

      if (url.startsWith('https://plex.tv/api/v2/resources')) {
        return createJsonResponse([
          {
            name: 'Home Plex',
            clientIdentifier: 'machine-home-123',
            provides: 'server',
            owned: true,
            productVersion: '1.43.5',
            connections: [
              {
                uri: 'https://relay.plex.tv:443',
                local: false,
                relay: true,
                protocol: 'https',
                address: 'relay.plex.tv',
                port: 443,
              },
              {
                uri: 'http://192.168.1.50:32400',
                local: true,
                relay: false,
                protocol: 'http',
                address: '192.168.1.50',
                port: 32400,
              },
            ],
          },
        ]);
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const instance = createApp({ dbPath: ':memory:', fetchFn: mockFetch });
    closeApp = instance.close;
    server = instance.app.listen(0);
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const id1 = instance.settingsRepo.getOrCreateClientIdentifier();
    const id2 = instance.settingsRepo.getOrCreateClientIdentifier();
    assert.equal(id1, id2);
    assert.ok(id1.startsWith('plexbrainz-'));

    const startRes = await fetch(`${baseUrl}/api/settings/plex-auth/pin`, { method: 'POST' });
    assert.equal(startRes.status, 200);
    const pin = (await startRes.json()) as { pinId: number; code: string; authUrl: string; clientIdentifier: string };
    assert.equal(pin.pinId, 98765);
    assert.equal(pin.code, 'ABCD');
    assert.ok(pin.authUrl.includes('https://app.plex.tv/auth#?'));
    assert.ok(pin.authUrl.includes(encodeURIComponent(id1)));

    const poll1 = await (await fetch(`${baseUrl}/api/settings/plex-auth/pin/98765`)).json() as {
      authorized: boolean;
    };
    assert.equal(poll1.authorized, false);

    const poll2 = await (await fetch(`${baseUrl}/api/settings/plex-auth/pin/98765`)).json() as {
      authorized: boolean;
      authToken?: string;
      servers?: Array<{ name: string; preferredUri: string; machineIdentifier: string }>;
    };
    assert.equal(poll2.authorized, true);
    assert.equal(poll2.authToken, 'plex-oauth-secret-token');
    assert.equal(poll2.servers?.length, 1);
    assert.equal(poll2.servers?.[0]?.preferredUri, 'http://192.168.1.50:32400');

    const saveRes = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        plexUrl: poll2.servers![0]!.preferredUri,
        plexToken: poll2.authToken,
        plexMachineId: poll2.servers![0]!.machineIdentifier,
      }),
    });
    assert.equal(saveRes.status, 200);
    const saved = instance.settingsRepo.getSettings();
    assert.equal(saved.plexUrl, 'http://192.168.1.50:32400');
    assert.equal(saved.plexToken, 'plex-oauth-secret-token');
    assert.equal(saved.plexMachineId, 'machine-home-123');
  });

  it('records missing tracks during chaining and adds missing album to Lidarr (#7)', async () => {
    let lidarrAddedPayload: Record<string, unknown> | null = null;
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url.includes('labs.api.listenbrainz.org/similar-recordings/json')) {
        return createJsonResponse([
          {
            recording_mbid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
            recording_name: 'Missing Synth Track',
            artist_credit_name: 'Missing Artist',
            score: 0.92,
          },
          {
            recording_mbid: '22222222-2222-2222-2222-222222222222',
            recording_name: 'Nightcall',
            artist_credit_name: 'Kavinsky',
            score: 0.85,
          },
        ]);
      }

      if (url.startsWith('https://musicbrainz.org/ws/2/recording/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')) {
        return createJsonResponse({
          id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
          title: 'Missing Synth Track',
          releases: [
            {
              id: 'rel-1',
              'release-group': {
                id: 'rg-missing-album-1',
                title: 'Missing Album',
                'primary-type': 'Album',
                'secondary-types': [],
              },
            },
          ],
        });
      }

      if (url === 'http://127.0.0.1:8686/api/v1/system/status') {
        return createJsonResponse({ version: '2.8.0.4493' });
      }
      if (url === 'http://127.0.0.1:8686/api/v1/qualityprofile') {
        return createJsonResponse([{ id: 1, name: 'Lossless' }]);
      }
      if (url === 'http://127.0.0.1:8686/api/v1/metadataprofile') {
        return createJsonResponse([{ id: 1, name: 'Standard' }]);
      }
      if (url === 'http://127.0.0.1:8686/api/v1/rootfolder') {
        return createJsonResponse([{ id: 1, path: '/music', freeSpace: 100000 }]);
      }
      if (url.startsWith('http://127.0.0.1:8686/api/v1/album/lookup')) {
        return createJsonResponse([
          {
            id: 0,
            title: 'Missing Album',
            foreignAlbumId: 'rg-missing-album-1',
            artist: {
              id: 0,
              artistName: 'Missing Artist',
              foreignArtistId: 'art-1',
            },
          },
        ]);
      }
      if (url === 'http://127.0.0.1:8686/api/v1/album' && init?.method === 'POST') {
        lidarrAddedPayload = JSON.parse(String(init.body)) as Record<string, unknown>;
        return createJsonResponse({ id: 42, ...lidarrAddedPayload });
      }

      return createJsonResponse([]);
    };

    const instance = createApp({
      dbPath: ':memory:',
      fetchFn: mockFetch,
      chainRequestDelayMs: 0,
    });
    closeApp = instance.close;

    instance.trackRepo.syncLibrarySnapshot([
      {
        ratingKey: '101',
        sectionId: '1',
        title: 'Midnight City',
        artist: 'M83',
        albumArtist: 'M83',
        album: 'Hurry Up, We Are Dreaming',
        durationMs: 240000,
        trackNumber: 1,
        discNumber: 1,
        year: 2011,
        thumb: null,
        mbid: '11111111-1111-1111-1111-111111111111',
      },
      {
        ratingKey: '102',
        sectionId: '1',
        title: 'Nightcall',
        artist: 'Kavinsky',
        albumArtist: 'Kavinsky',
        album: 'OutRun',
        durationMs: 258000,
        trackNumber: 1,
        discNumber: 1,
        year: 2013,
        thumb: null,
        mbid: '22222222-2222-2222-2222-222222222222',
      },
    ]);

    const result = await instance.playlistChain.generatePlaylist({
      seedRatingKey: '101',
      limit: 2,
    });

    server = instance.app.listen(0);
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const missingRes = await fetch(`${baseUrl}/api/playlists/${result.playlist.id}/missing`);
    assert.equal(missingRes.status, 200);
    const missingData = (await missingRes.json()) as {
      missing: Array<{ artist: string; title: string; recordingMbid: string | null; hitCount: number }>;
    };
    assert.equal(missingData.missing.length, 1);
    assert.equal(missingData.missing[0]?.artist, 'Missing Artist');
    assert.equal(missingData.missing[0]?.title, 'Missing Synth Track');
    assert.equal(missingData.missing[0]?.recordingMbid, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
    assert.equal(missingData.missing[0]?.hitCount, 1);

    // Configure Lidarr in settings
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lidarrUrl: 'http://127.0.0.1:8686',
        lidarrApiKey: 'lidarr-test-key',
      }),
    });

    const testLidarrRes = await fetch(`${baseUrl}/api/settings/test-lidarr`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(testLidarrRes.status, 200);
    const testLidarrJson = (await testLidarrRes.json()) as { ok: boolean; version?: string };
    assert.equal(testLidarrJson.ok, true);
    assert.equal(testLidarrJson.version, '2.8.0.4493');

    const addLidarrRes = await fetch(`${baseUrl}/api/playlists/${result.playlist.id}/missing/lidarr`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        artist: 'Missing Artist',
        title: 'Missing Synth Track',
        recordingMbid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      }),
    });
    assert.equal(addLidarrRes.status, 200);
    const addLidarrJson = (await addLidarrRes.json()) as {
      ok: boolean;
      albumTitle?: string;
      releaseGroupMbid?: string;
    };
    assert.equal(addLidarrJson.ok, true);
    assert.equal(addLidarrJson.albumTitle, 'Missing Album');
    assert.equal(addLidarrJson.releaseGroupMbid, 'rg-missing-album-1');
    assert.ok(lidarrAddedPayload);
    assert.equal((lidarrAddedPayload as { monitored?: boolean }).monitored, true);
  });

  it('schedules living playlists in regenerate and rotate modes with optional Plex auto-sync (#8)', async () => {
    let plexSyncCalls = 0;
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url.includes('labs.api.listenbrainz.org/similar-recordings/json')) {
        return createJsonResponse([
          {
            recording_mbid: '22222222-2222-2222-2222-222222222222',
            recording_name: 'Nightcall',
            artist_credit_name: 'Kavinsky',
            score: 0.9,
          },
          {
            recording_mbid: '33333333-3333-3333-3333-333333333333',
            recording_name: 'A Real Hero',
            artist_credit_name: 'College',
            score: 0.85,
          },
        ]);
      }

      if (url.startsWith('http://127.0.0.1:32400/identity')) {
        return createJsonResponse({
          MediaContainer: { machineIdentifier: 'plex-srv-1', friendlyName: 'Plex', version: '1.43.5' },
        });
      }

      if (url.startsWith('http://127.0.0.1:32400/playlists/plex-pl-1/items') && init?.method === 'DELETE') {
        return createJsonResponse({});
      }

      if (url.startsWith('http://127.0.0.1:32400/playlists/plex-pl-1/items') && init?.method === 'PUT') {
        plexSyncCalls += 1;
        return createJsonResponse({});
      }

      if (url.startsWith('http://127.0.0.1:32400/playlists') && init?.method === 'POST') {
        plexSyncCalls += 1;
        return createJsonResponse({
          MediaContainer: {
            Metadata: [{ ratingKey: 'plex-pl-1', title: 'Living Synth' }],
          },
        });
      }

      return createJsonResponse([]);
    };

    const instance = createApp({
      dbPath: ':memory:',
      fetchFn: mockFetch,
      chainRequestDelayMs: 0,
    });
    closeApp = instance.close;

    instance.settingsRepo.updateSettings({
      plexUrl: 'http://127.0.0.1:32400',
      plexToken: 'plex-tok',
      plexMachineId: 'plex-srv-1',
    });

    instance.trackRepo.syncLibrarySnapshot([
      {
        ratingKey: '101',
        sectionId: '1',
        title: 'Midnight City',
        artist: 'M83',
        albumArtist: 'M83',
        album: 'Hurry Up, We Are Dreaming',
        durationMs: 240000,
        trackNumber: 1,
        discNumber: 1,
        year: 2011,
        thumb: null,
        mbid: '11111111-1111-1111-1111-111111111111',
      },
      {
        ratingKey: '102',
        sectionId: '1',
        title: 'Nightcall',
        artist: 'Kavinsky',
        albumArtist: 'Kavinsky',
        album: 'OutRun',
        durationMs: 258000,
        trackNumber: 1,
        discNumber: 1,
        year: 2013,
        thumb: null,
        mbid: '22222222-2222-2222-2222-222222222222',
      },
      {
        ratingKey: '103',
        sectionId: '1',
        title: 'A Real Hero',
        artist: 'College',
        albumArtist: 'College',
        album: 'Drive OST',
        durationMs: 267000,
        trackNumber: 1,
        discNumber: 1,
        year: 2011,
        thumb: null,
        mbid: '33333333-3333-3333-3333-333333333333',
      },
    ]);

    const generated = await instance.playlistChain.generatePlaylist({
      seedRatingKey: '101',
      limit: 2,
      name: 'Living Synth',
    });

    server = instance.app.listen(0);
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Configure regenerate schedule with auto-sync
    const schedRes = await fetch(`${baseUrl}/api/playlists/${generated.playlist.id}/schedule`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scheduleIntervalMinutes: 1440,
        scheduleMode: 'regenerate',
        scheduleAutoSync: true,
      }),
    });
    assert.equal(schedRes.status, 200);
    const schedData = (await schedRes.json()) as {
      playlist: { scheduleIntervalMinutes: number; scheduleMode: string; scheduleAutoSync: boolean; scheduleNextRunAt: string | null };
    };
    assert.equal(schedData.playlist.scheduleIntervalMinutes, 1440);
    assert.equal(schedData.playlist.scheduleMode, 'regenerate');
    assert.equal(schedData.playlist.scheduleAutoSync, true);
    assert.ok(schedData.playlist.scheduleNextRunAt);

    // Run schedule now
    const runRes = await fetch(`${baseUrl}/api/playlists/${generated.playlist.id}/schedule/run`, {
      method: 'POST',
    });
    assert.equal(runRes.status, 200);
    const runData = (await runRes.json()) as {
      playlist: {
        status: string;
        plexPlaylistId: string | null;
        scheduleLastStatus: string | null;
        tracks: Array<{ ratingKey: string }>;
      };
    };
    assert.equal(runData.playlist.scheduleLastStatus, 'success');
    assert.equal(runData.playlist.status, 'synced');
    assert.equal(runData.playlist.plexPlaylistId, 'plex-pl-1');
    assert.equal(runData.playlist.tracks.length, 2);
    assert.ok(plexSyncCalls >= 1);

    // Switch to rotate mode and test trim + continue
    await fetch(`${baseUrl}/api/playlists/${generated.playlist.id}/schedule`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scheduleIntervalMinutes: 720,
        scheduleMode: 'rotate',
        scheduleRotateCount: 1,
        scheduleAutoSync: false,
      }),
    });

    const rotateRes = await fetch(`${baseUrl}/api/playlists/${generated.playlist.id}/schedule/run`, {
      method: 'POST',
    });
    assert.equal(rotateRes.status, 200);
    const rotateData = (await rotateRes.json()) as {
      playlist: {
        scheduleLastStatus: string | null;
        tracks: Array<{ ratingKey: string }>;
      };
    };
    assert.equal(rotateData.playlist.scheduleLastStatus, 'success');
    assert.equal(rotateData.playlist.tracks.length, 2);
    assert.equal(rotateData.playlist.tracks[0]?.ratingKey, '102');
    assert.equal(rotateData.playlist.tracks[1]?.ratingKey, '103');
  });
});
