import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadEnvDefaults } from '../server/config.js';
import { AppDatabase } from '../server/db/database.js';
import { SettingsRepo } from '../server/db/settingsRepo.js';
import { TrackRepo } from '../server/db/trackRepo.js';
import { PlexClient } from '../server/services/plexClient.js';
import { LibrarySyncService } from '../server/services/librarySync.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('SQLite Library Caching & Sync Scheduler', () => {
  it('syncs paginated Plex music sections into SQLite, supports search, and prunes removed tracks on re-sync', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const env = loadEnvDefaults({
        PLEX_URL: 'http://plex.local:32400',
        PLEX_TOKEN: 'secret-plex-token',
        SYNC_INTERVAL_MINUTES: '30',
      });
      const settingsRepo = new SettingsRepo(database, env);
      const trackRepo = new TrackRepo(database);

      let syncPass = 1;
      const requestedPaths: string[] = [];

      const mockFetch: typeof fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        const headers = new Headers(init?.headers);
        assert.equal(headers.get('X-Plex-Token'), 'secret-plex-token');
        requestedPaths.push(`${url.pathname}${url.search}`);

        if (url.pathname === '/') {
          return jsonResponse({
            MediaContainer: {
              machineIdentifier: 'machine-abc-123',
              friendlyName: 'Home Plex',
              version: '1.41.0',
            },
          });
        }

        if (url.pathname === '/library/sections') {
          return jsonResponse({
            MediaContainer: {
              Directory: [
                { key: '1', title: 'Movies', type: 'movie' },
                { key: '2', title: 'Music', type: 'artist', uuid: 'u-music' },
                { key: '3', title: 'Soundtracks', type: 'artist', uuid: 'u-ost' },
              ],
            },
          });
        }

        if (url.pathname === '/library/sections/2/all') {
          const typeParam = url.searchParams.get('type');
          if (typeParam === '8') {
            return jsonResponse({
              MediaContainer: {
                totalSize: 1,
                size: 1,
                Metadata: [
                  {
                    ratingKey: 'artist-daft',
                    title: 'Daft Punk',
                    Guid: [{ id: 'mbid://056e4f3e-d505-4dad-8ec1-d04f521cbb56' }],
                    Genre: [{ tag: 'Electronic' }, { tag: 'French House' }],
                    Style: [{ tag: 'House' }],
                    Mood: [{ tag: 'Energetic' }],
                  },
                ],
              },
            });
          }
          assert.equal(typeParam, '10');
          const start = Number(url.searchParams.get('X-Plex-Container-Start') ?? 0);
          if (syncPass === 1) {
            // Two pages (pageSize = 2)
            if (start === 0) {
              return jsonResponse({
                MediaContainer: {
                  totalSize: 3,
                  size: 2,
                  Metadata: [
                    {
                      ratingKey: '501',
                      title: 'Around the World',
                      grandparentTitle: 'Daft Punk',
                      parentTitle: 'Homework',
                      duration: 429000,
                      index: 7,
                      parentIndex: 1,
                      parentYear: 1997,
                      thumb: '/library/metadata/501/thumb/1',
                    },
                    {
                      ratingKey: '502',
                      title: 'One More Time',
                      grandparentTitle: 'Daft Punk',
                      parentTitle: 'Discovery',
                      duration: 320000,
                      index: 1,
                      parentIndex: 1,
                      parentYear: 2001,
                    },
                  ],
                },
              });
            }
            return jsonResponse({
              MediaContainer: {
                totalSize: 3,
                size: 1,
                Metadata: [
                  {
                    ratingKey: '503',
                    title: 'Deleted Soon Track',
                    grandparentTitle: 'Old Artist',
                    parentTitle: 'Old Album',
                    duration: 180000,
                  },
                ],
              },
            });
          }

          // Pass 2: track 503 removed from Plex, track 502 updated
          return jsonResponse({
            MediaContainer: {
              totalSize: 2,
              size: 2,
              Metadata: [
                {
                  ratingKey: '501',
                  title: 'Around the World',
                  grandparentTitle: 'Daft Punk',
                  parentTitle: 'Homework',
                  duration: 429000,
                },
                {
                  ratingKey: '502',
                  title: 'One More Time (Updated)',
                  grandparentTitle: 'Daft Punk',
                  parentTitle: 'Discovery',
                  duration: 320000,
                },
              ],
            },
          });
        }

        if (url.pathname === '/library/sections/3/all') {
          return jsonResponse({
            MediaContainer: {
              totalSize: 1,
              size: 1,
              Metadata: [
                {
                  ratingKey: '601',
                  title: 'Time',
                  originalTitle: 'Hans Zimmer',
                  grandparentTitle: 'Various Artists',
                  parentTitle: 'Inception OST',
                  duration: 275000,
                },
              ],
            },
          });
        }

        return new Response('Not Found', { status: 404 });
      };

      const plexClient = new PlexClient({ fetchFn: mockFetch, pageSize: 2 });
      const syncService = new LibrarySyncService(settingsRepo, trackRepo, plexClient);

      const firstRun = await syncService.syncNow();
      assert.equal(firstRun.status, 'success');
      assert.equal(firstRun.tracksSynced, 4);
      assert.equal(firstRun.tracksRemoved, 0);
      assert.equal(settingsRepo.getSettings().plexMachineId, 'machine-abc-123');

      // Movies section (1) was NOT queried
      assert.equal(
        requestedPaths.some((p) => p.includes('/library/sections/1/')),
        false,
      );

      // Compilation track uses originalTitle as track artist and grandparentTitle as albumArtist
      const ostTrack = trackRepo.getByRatingKey('601');
      assert.equal(ostTrack?.artist, 'Hans Zimmer');
      assert.equal(ostTrack?.albumArtist, 'Various Artists');

      // Artist metadata (MBID, genres, styles, moods) enriched onto tracks
      const daftTrack = trackRepo.getByRatingKey('501');
      assert.equal(daftTrack?.artistMbid, '056e4f3e-d505-4dad-8ec1-d04f521cbb56');
      assert.deepEqual(daftTrack?.genres, ['Electronic', 'French House']);
      assert.deepEqual(daftTrack?.styles, ['House']);
      assert.deepEqual(daftTrack?.moods, ['Energetic']);

      // FTS5 search works cleanly
      const searchRes = trackRepo.searchTracks('Daft');
      assert.equal(searchRes.total, 2);

      // Restrict sections to section 2 only and re-sync
      settingsRepo.updateSettings({ plexSectionIds: ['2'] });
      syncPass = 2;
      const secondRun = await syncService.syncNow();
      assert.equal(secondRun.status, 'success');
      assert.equal(secondRun.tracksSynced, 2);
      // Both track 503 (deleted on Plex) and track 601 (deselected section 3) pruned
      assert.equal(secondRun.tracksRemoved, 2);
      assert.equal(trackRepo.getStats().totalTracks, 2);
      assert.equal(trackRepo.getByRatingKey('502')?.title, 'One More Time (Updated)');
      assert.equal(trackRepo.getByRatingKey('503'), null);
      assert.equal(trackRepo.getByRatingKey('601'), null);
    } finally {
      database.close();
    }
  });

  it('configures, reschedules, and disables the background sync scheduler cleanly', () => {
    const database = new AppDatabase(':memory:');
    try {
      const env = loadEnvDefaults({ SYNC_INTERVAL_MINUTES: '45' });
      const settingsRepo = new SettingsRepo(database, env);
      const trackRepo = new TrackRepo(database);
      const plexClient = new PlexClient();

      const scheduledIntervals: number[] = [];
      let clearedCount = 0;
      let nextHandle = 1;

      const fakeSetInterval = ((_fn: () => void, ms?: number) => {
        scheduledIntervals.push(ms ?? 0);
        return nextHandle++ as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval;

      const fakeClearInterval = ((_id: ReturnType<typeof setInterval>) => {
        clearedCount += 1;
      }) as typeof clearInterval;

      const syncService = new LibrarySyncService(settingsRepo, trackRepo, plexClient, {
        setIntervalFn: fakeSetInterval,
        clearIntervalFn: fakeClearInterval,
      });

      syncService.configureScheduler();
      assert.deepEqual(scheduledIntervals, [45 * 60_000]);
      assert.ok(syncService.getStatus().nextScheduledSyncAt);

      // Change interval to 15 minutes and reschedule
      settingsRepo.updateSettings({ syncIntervalMinutes: 15 });
      syncService.configureScheduler();
      assert.equal(clearedCount, 1);
      assert.deepEqual(scheduledIntervals, [45 * 60_000, 15 * 60_000]);
      assert.equal(syncService.getStatus().syncIntervalMinutes, 15);

      // Disable auto-sync (0)
      settingsRepo.updateSettings({ syncIntervalMinutes: 0 });
      syncService.configureScheduler();
      assert.equal(clearedCount, 2);
      assert.equal(syncService.getStatus().nextScheduledSyncAt, null);
    } finally {
      database.close();
    }
  });

  it('syncs large libraries (>150k tracks) without exceeding call stack size', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const env = loadEnvDefaults({
        PLEX_URL: 'http://plex.local:32400',
        PLEX_TOKEN: 'secret-plex-token',
      });
      const settingsRepo = new SettingsRepo(database, env);
      const trackRepo = new TrackRepo(database);

      const largeTrackCount = 150_000;
      const largeSectionTracks = Array.from({ length: largeTrackCount }, (_, i) => ({
        ratingKey: String(i + 1),
        sectionId: '2',
        title: `Track ${i + 1}`,
        artist: `Artist ${i % 500}`,
        albumArtist: `Artist ${i % 500}`,
        album: `Album ${i % 1000}`,
        durationMs: 200_000,
        trackNumber: (i % 12) + 1,
        discNumber: 1,
        year: 2020,
        thumb: null,
        mbid: null,
      }));

      const fakePlexClient = {
        async getIdentity() {
          return {
            machineIdentifier: 'machine-large-test',
            friendlyName: 'Large Plex',
            version: '1.41.0',
          };
        },
        async getMusicSections() {
          return [{ key: '2', title: 'Music', type: 'artist' }];
        },
        async getSectionTracks() {
          return largeSectionTracks;
        },
      } as unknown as PlexClient;

      const syncService = new LibrarySyncService(settingsRepo, trackRepo, fakePlexClient);
      const run = await syncService.syncNow();
      assert.equal(run.status, 'success');
      assert.equal(run.tracksSynced, largeTrackCount);
      assert.equal(trackRepo.getStats().totalTracks, largeTrackCount);
    } finally {
      database.close();
    }
  });

  it('migrates an existing tracks table missing artist_mbid and tag columns before creating indexes', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plexbrainz-migrate-'));
    const dbPath = path.join(tmpDir, 'legacy.db');
    try {
      const legacyDb = new DatabaseSync(dbPath);
      legacyDb.exec(`
        CREATE TABLE tracks (
          rating_key TEXT PRIMARY KEY,
          section_id TEXT NOT NULL,
          title TEXT NOT NULL,
          artist TEXT NOT NULL,
          album_artist TEXT NOT NULL,
          album TEXT NOT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          track_number INTEGER,
          disc_number INTEGER,
          year INTEGER,
          thumb TEXT,
          mbid TEXT,
          norm_artist TEXT NOT NULL,
          norm_album_artist TEXT NOT NULL,
          norm_title TEXT NOT NULL,
          loose_artist TEXT NOT NULL,
          loose_album_artist TEXT NOT NULL,
          loose_title TEXT NOT NULL,
          synced_at TEXT NOT NULL
        );
      `);
      legacyDb.close();

      const migrated = new AppDatabase(dbPath);
      try {
        const cols = migrated.db
          .prepare('PRAGMA table_info(tracks)')
          .all() as Array<{ name: string }>;
        const colNames = new Set(cols.map((c) => c.name));
        for (const col of ['mbid', 'artist_mbid', 'genres', 'styles', 'moods']) {
          assert.ok(colNames.has(col), `expected column ${col} to exist after migration`);
        }

        const indexes = migrated.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tracks'")
          .all() as Array<{ name: string }>;
        const indexNames = new Set(indexes.map((i) => i.name));
        assert.ok(indexNames.has('idx_tracks_mbid'));
        assert.ok(indexNames.has('idx_tracks_artist_mbid'));
      } finally {
        migrated.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
