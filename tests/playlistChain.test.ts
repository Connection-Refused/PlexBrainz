import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadEnvDefaults } from '../server/config.js';
import { AppDatabase } from '../server/db/database.js';
import { SettingsRepo } from '../server/db/settingsRepo.js';
import { TrackRepo, type UpsertTrackInput } from '../server/db/trackRepo.js';
import { PlaylistRepo } from '../server/db/playlistRepo.js';
import { LastFmClient } from '../server/services/lastfmClient.js';
import { PlaylistChainService } from '../server/services/playlistChain.js';
import type { ChainStepEvent } from '../shared/types.js';

function makeTrack(
  ratingKey: string,
  artist: string,
  title: string,
  album = 'Test Album',
): UpsertTrackInput {
  return {
    ratingKey,
    sectionId: '1',
    title,
    artist,
    albumArtist: artist,
    album,
    durationMs: 210_000,
    trackNumber: 1,
    discNumber: 1,
    year: 2010,
    thumb: `/library/metadata/${ratingKey}/thumb`,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Sequential Last.fm Chaining Algorithm', () => {
  it('skips missing tracks, picks first local match in order, and chains using the newly added track as the next seed', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const env = loadEnvDefaults({ LASTFM_API_KEY: 'test-lastfm-key' });
      const settingsRepo = new SettingsRepo(database, env);
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);

      trackRepo.syncLibrarySnapshot([
        makeTrack('1', 'Daft Punk', 'Digital Love'),
        makeTrack('2', 'Justice', 'D.A.N.C.E.'),
        makeTrack('3', 'Phoenix', 'Lisztomania'),
        makeTrack('4', 'MGMT', 'Kids'),
        makeTrack('5', 'Metronomy', 'The Look'),
      ]);

      const queriedSeeds: Array<{ artist: string; track: string; url: URL }> = [];

      const mockFetch: typeof fetch = async (input) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        assert.equal(url.searchParams.get('method'), 'track.getSimilar');
        assert.equal(url.searchParams.get('autocorrect'), '1');
        assert.equal(url.searchParams.get('format'), 'json');
        assert.equal(url.searchParams.get('api_key'), 'test-lastfm-key');

        const artist = url.searchParams.get('artist') ?? '';
        const track = url.searchParams.get('track') ?? '';
        queriedSeeds.push({ artist, track, url });

        const key = `${artist}::${track}`;
        if (key === 'Daft Punk::Digital Love') {
          return jsonResponse({
            similartracks: {
              track: [
                { name: 'Not In Library 1', artist: { name: 'Modjo' }, match: '0.99' },
                { name: 'Not In Library 2', artist: { name: 'Stardust' }, match: '0.95' },
                { name: 'D.A.N.C.E.', artist: { name: 'Justice' }, match: '0.88' },
                { name: 'Kids', artist: { name: 'MGMT' }, match: '0.80' },
              ],
            },
          });
        }
        if (key === 'Justice::D.A.N.C.E.') {
          return jsonResponse({
            similartracks: {
              track: [
                // Already in playlist (seed) -> must be skipped!
                { name: 'Digital Love', artist: { name: 'Daft Punk' }, match: '0.96' },
                { name: 'Missing French Track', artist: { name: 'Kavinsky' }, match: '0.90' },
                { name: 'Lisztomania', artist: { name: 'Phoenix' }, match: '0.84' },
              ],
            },
          });
        }
        if (key === 'Phoenix::Lisztomania') {
          return jsonResponse({
            similartracks: {
              track: [
                // Duplicates -> skipped
                { name: 'D.A.N.C.E.', artist: { name: 'Justice' }, match: '0.92' },
                { name: 'Digital Love', artist: { name: 'Daft Punk' }, match: '0.89' },
                { name: 'Kids', artist: { name: 'MGMT' }, match: '0.81' },
              ],
            },
          });
        }
        return jsonResponse({ similartracks: { track: [] } });
      };

      const lastFmClient = new LastFmClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 });
      const chainService = new PlaylistChainService(
        settingsRepo,
        trackRepo,
        playlistRepo,
        lastFmClient,
        { requestDelayMs: 0 },
      );

      const events: ChainStepEvent[] = [];
      const result = await chainService.generatePlaylist({
        seedRatingKey: '1',
        limit: 4,
        name: 'French Touch Chain',
        onEvent: (ev) => events.push(ev),
      });

      assert.equal(result.stopReason, 'limit_reached');
      assert.equal(result.playlist.name, 'French Touch Chain');
      assert.equal(result.playlist.status, 'draft');
      assert.equal(result.playlist.tracks.length, 4);

      // Exact sequential chain order
      assert.deepEqual(
        result.playlist.tracks.map((t) => t.ratingKey),
        ['1', '2', '3', '4'],
      );

      // Verify each hop queried Last.fm with the NEWLY ADDED track as the seed
      assert.deepEqual(
        queriedSeeds.map((q) => `${q.artist}::${q.track}`),
        ['Daft Punk::Digital Love', 'Justice::D.A.N.C.E.', 'Phoenix::Lisztomania'],
      );

      // Verify chaining provenance metadata stored in SQLite
      assert.equal(result.playlist.tracks[0]?.sourceSeedRatingKey, null);
      assert.equal(result.playlist.tracks[1]?.sourceSeedRatingKey, '1');
      assert.equal(result.playlist.tracks[1]?.candidateRank, 3);
      assert.equal(result.playlist.tracks[2]?.sourceSeedRatingKey, '2');
      assert.equal(result.playlist.tracks[2]?.candidateRank, 3);
      assert.equal(result.playlist.tracks[3]?.sourceSeedRatingKey, '3');
      assert.equal(result.playlist.tracks[3]?.candidateRank, 3);

      // Verify skipped counters
      assert.equal(result.totalSkippedMissing, 3);
      assert.equal(result.totalSkippedDuplicate, 3);

      // Verify persisted in SQLite
      const loaded = playlistRepo.getPlaylist(result.playlist.id);
      assert.equal(loaded?.tracks.length, 4);

      // Verify progress events emitted: started + 3 hops + completed
      assert.deepEqual(
        events.map((e) => e.type),
        ['started', 'hop', 'hop', 'hop', 'completed'],
      );
    } finally {
      database.close();
    }
  });

  it('deduplicates alternate remaster/deluxe editions of songs already in the playlist', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const env = loadEnvDefaults({ LASTFM_API_KEY: 'key' });
      const settingsRepo = new SettingsRepo(database, env);
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);

      trackRepo.syncLibrarySnapshot([
        makeTrack('10', 'Queen', 'Bohemian Rhapsody', 'A Night at the Opera'),
        makeTrack('11', 'Queen', 'Bohemian Rhapsody (2011 Remaster)', 'Greatest Hits'),
        makeTrack('12', 'David Bowie', 'Heroes'),
      ]);

      const mockFetch: typeof fetch = async () =>
        jsonResponse({
          similartracks: {
            track: [
              // Must NOT match ratingKey 11 because Bohemian Rhapsody is already in the playlist!
              { name: 'Bohemian Rhapsody (2011 Remaster)', artist: { name: 'Queen' }, match: '0.99' },
              { name: 'Heroes', artist: { name: 'David Bowie' }, match: '0.85' },
            ],
          },
        });

      const chainService = new PlaylistChainService(
        settingsRepo,
        trackRepo,
        playlistRepo,
        new LastFmClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 }),
        { requestDelayMs: 0 },
      );

      const res = await chainService.generatePlaylist({ seedRatingKey: '10', limit: 2 });
      assert.deepEqual(
        res.playlist.tracks.map((t) => t.ratingKey),
        ['10', '12'],
      );
      assert.equal(res.totalSkippedDuplicate, 1);
    } finally {
      database.close();
    }
  });

  it('handles dead ends cleanly when no further matches exist in the local library', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const env = loadEnvDefaults({ LASTFM_API_KEY: 'key' });
      const settingsRepo = new SettingsRepo(database, env);
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);

      trackRepo.syncLibrarySnapshot([
        makeTrack('1', 'Artist A', 'Track A'),
        makeTrack('2', 'Artist B', 'Track B'),
      ]);

      const mockFetch: typeof fetch = async (input) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        if (url.searchParams.get('track') === 'Track A') {
          // Also verify single-object similartracks.track handling
          return jsonResponse({
            similartracks: {
              track: { name: 'Track B', artist: { name: 'Artist B' }, match: '0.9' },
            },
          });
        }
        // Track B returns Last.fm error 6 (Track not found)
        return jsonResponse({ error: 6, message: 'Track not found' });
      };

      const chainService = new PlaylistChainService(
        settingsRepo,
        trackRepo,
        playlistRepo,
        new LastFmClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 }),
        { requestDelayMs: 0 },
      );

      const result = await chainService.generatePlaylist({ seedRatingKey: '1', limit: 10 });
      assert.equal(result.stopReason, 'dead_end');
      assert.equal(result.playlist.stopReason, 'dead_end');
      assert.deepEqual(
        result.playlist.tracks.map((t) => t.ratingKey),
        ['1', '2'],
      );
    } finally {
      database.close();
    }
  });

  it('retries Last.fm with a cleaned title when raw Plex edition tag returns no results', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const env = loadEnvDefaults({ LASTFM_API_KEY: 'key' });
      const settingsRepo = new SettingsRepo(database, env);
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);

      trackRepo.syncLibrarySnapshot([
        makeTrack('1', 'Fleetwood Mac', 'Dreams (2004 Remaster)'),
        makeTrack('2', 'Fleetwood Mac', 'The Chain'),
      ]);

      const calls: string[] = [];
      const mockFetch: typeof fetch = async (input) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        const track = url.searchParams.get('track') ?? '';
        calls.push(track);
        if (track === 'Dreams (2004 Remaster)') {
          return jsonResponse({ error: 6, message: 'Track not found' });
        }
        return jsonResponse({
          similartracks: {
            track: [{ name: 'The Chain', artist: { name: 'Fleetwood Mac' }, match: '0.91' }],
          },
        });
      };

      const chainService = new PlaylistChainService(
        settingsRepo,
        trackRepo,
        playlistRepo,
        new LastFmClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 }),
        { requestDelayMs: 0 },
      );

      const res = await chainService.generatePlaylist({ seedRatingKey: '1', limit: 2 });
      assert.deepEqual(calls, ['Dreams (2004 Remaster)', 'Dreams']);
      assert.deepEqual(
        res.playlist.tracks.map((t) => t.ratingKey),
        ['1', '2'],
      );
    } finally {
      database.close();
    }
  });

  it('supports cancellation via AbortSignal and keeps the partial playlist draft locally', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const env = loadEnvDefaults({ LASTFM_API_KEY: 'key' });
      const settingsRepo = new SettingsRepo(database, env);
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);

      trackRepo.syncLibrarySnapshot([
        makeTrack('1', 'A', 'One'),
        makeTrack('2', 'B', 'Two'),
        makeTrack('3', 'C', 'Three'),
      ]);

      const controller = new AbortController();
      let hopNum = 0;

      const mockFetch: typeof fetch = async () => {
        hopNum += 1;
        if (hopNum === 1) {
          return jsonResponse({
            similartracks: {
              track: [{ name: 'Two', artist: { name: 'B' }, match: '0.9' }],
            },
          });
        }
        return jsonResponse({
          similartracks: {
            track: [{ name: 'Three', artist: { name: 'C' }, match: '0.9' }],
          },
        });
      };

      const chainService = new PlaylistChainService(
        settingsRepo,
        trackRepo,
        playlistRepo,
        new LastFmClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 }),
        { requestDelayMs: 0 },
      );

      const res = await chainService.generatePlaylist({
        seedRatingKey: '1',
        limit: 5,
        signal: controller.signal,
        onEvent: (ev) => {
          if (ev.type === 'hop' && ev.currentCount === 2) {
            controller.abort();
          }
        },
      });

      assert.equal(res.stopReason, 'cancelled');
      assert.deepEqual(
        res.playlist.tracks.map((t) => t.ratingKey),
        ['1', '2'],
      );
    } finally {
      database.close();
    }
  });
});
