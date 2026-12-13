import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../server/db/database.js';
import { TrackRepo, type UpsertTrackInput } from '../server/db/trackRepo.js';
import { PlaylistRepo } from '../server/db/playlistRepo.js';
import { ListenBrainzClient } from '../server/services/listenbrainzClient.js';
import { PlaylistChainService } from '../server/services/playlistChain.js';
import type { ChainStepEvent } from '../shared/types.js';

function makeTrack(
  ratingKey: string,
  artist: string,
  title: string,
  album = 'Test Album',
  mbid: string | null = null,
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
    mbid,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function parseJsonBody<T>(init?: RequestInit): T {
  const raw = typeof init?.body === 'string' ? init.body : '[]';
  return JSON.parse(raw) as T;
}

describe('Sequential ListenBrainz Chaining Algorithm', () => {
  it('skips missing tracks, picks first local match in order, and chains using the newly added track as the next seed', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);

      trackRepo.syncLibrarySnapshot([
        makeTrack('1', 'Daft Punk', 'Digital Love', 'Discovery', 'mbid-digital-love'),
        makeTrack('2', 'Justice', 'D.A.N.C.E.', 'Cross', 'mbid-dance'),
        makeTrack('3', 'Phoenix', 'Lisztomania', 'Wolfgang Amadeus Phoenix', 'mbid-lisztomania'),
        makeTrack('4', 'MGMT', 'Kids', 'Oracular Spectacular', 'mbid-kids'),
        makeTrack('5', 'Metronomy', 'The Look', 'The English Riviera', 'mbid-the-look'),
      ]);

      const queriedMbids: string[] = [];

      const mockFetch: typeof fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        assert.equal(url.pathname, '/similar-recordings/json');
        assert.equal(init?.method, 'POST');

        const body = parseJsonBody<Array<{ recording_mbids?: string[]; algorithm?: string }>>(init);
        const seedMbid = body[0]?.recording_mbids?.[0] ?? '';
        queriedMbids.push(seedMbid);

        if (seedMbid === 'mbid-digital-love') {
          return jsonResponse([
            {
              recording_mbid: 'mbid-missing-1',
              recording_name: 'Not In Library 1',
              artist_credit_name: 'Modjo',
              score: 500,
            },
            {
              recording_mbid: 'mbid-missing-2',
              recording_name: 'Not In Library 2',
              artist_credit_name: 'Stardust',
              score: 480,
            },
            {
              recording_mbid: 'mbid-dance',
              recording_name: 'D.A.N.C.E.',
              artist_credit_name: 'Justice',
              score: 440,
            },
            {
              recording_mbid: 'mbid-kids',
              recording_name: 'Kids',
              artist_credit_name: 'MGMT',
              score: 400,
            },
          ]);
        }
        if (seedMbid === 'mbid-dance') {
          return jsonResponse([
            // Already in playlist (seed) -> must be skipped!
            {
              recording_mbid: 'mbid-digital-love',
              recording_name: 'Digital Love',
              artist_credit_name: 'Daft Punk',
              score: 490,
            },
            {
              recording_mbid: 'mbid-missing-3',
              recording_name: 'Missing French Track',
              artist_credit_name: 'Kavinsky',
              score: 450,
            },
            {
              recording_mbid: 'mbid-lisztomania',
              recording_name: 'Lisztomania',
              artist_credit_name: 'Phoenix',
              score: 420,
            },
          ]);
        }
        if (seedMbid === 'mbid-lisztomania') {
          return jsonResponse([
            // Duplicates -> skipped
            {
              recording_mbid: 'mbid-dance',
              recording_name: 'D.A.N.C.E.',
              artist_credit_name: 'Justice',
              score: 460,
            },
            {
              recording_mbid: 'mbid-digital-love',
              recording_name: 'Digital Love',
              artist_credit_name: 'Daft Punk',
              score: 445,
            },
            {
              recording_mbid: 'mbid-kids',
              recording_name: 'Kids',
              artist_credit_name: 'MGMT',
              score: 405,
            },
          ]);
        }
        return jsonResponse([]);
      };

      const lbClient = new ListenBrainzClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 });
      const chainService = new PlaylistChainService(trackRepo, playlistRepo, lbClient, {
        requestDelayMs: 0,
      });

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

      // Verify each hop queried ListenBrainz with the NEWLY ADDED track's MBID as the seed
      assert.deepEqual(queriedMbids, ['mbid-digital-love', 'mbid-dance', 'mbid-lisztomania']);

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
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);

      trackRepo.syncLibrarySnapshot([
        makeTrack('10', 'Queen', 'Bohemian Rhapsody', 'A Night at the Opera', 'mbid-bohemian-orig'),
        makeTrack(
          '11',
          'Queen',
          'Bohemian Rhapsody (2011 Remaster)',
          'Greatest Hits',
          'mbid-bohemian-remaster',
        ),
        makeTrack('12', 'David Bowie', 'Heroes', 'Heroes', 'mbid-heroes'),
      ]);

      const mockFetch: typeof fetch = async () =>
        jsonResponse([
          // Must NOT match ratingKey 11 because Bohemian Rhapsody is already in the playlist!
          {
            recording_mbid: 'mbid-bohemian-remaster',
            recording_name: 'Bohemian Rhapsody (2011 Remaster)',
            artist_credit_name: 'Queen',
            score: 495,
          },
          {
            recording_mbid: 'mbid-heroes',
            recording_name: 'Heroes',
            artist_credit_name: 'David Bowie',
            score: 425,
          },
        ]);

      const chainService = new PlaylistChainService(
        trackRepo,
        playlistRepo,
        new ListenBrainzClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 }),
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
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);

      trackRepo.syncLibrarySnapshot([
        makeTrack('1', 'Artist A', 'Track A', 'Album A', 'mbid-a'),
        makeTrack('2', 'Artist B', 'Track B', 'Album B', 'mbid-b'),
      ]);

      const mockFetch: typeof fetch = async (_input, init) => {
        const body = parseJsonBody<Array<{ recording_mbids?: string[] }>>(init);
        const seedMbid = body[0]?.recording_mbids?.[0];
        if (seedMbid === 'mbid-a') {
          return jsonResponse([
            {
              recording_mbid: 'mbid-b',
              recording_name: 'Track B',
              artist_credit_name: 'Artist B',
              score: 300,
            },
          ]);
        }
        // Track B has no similar recordings
        return jsonResponse([]);
      };

      const chainService = new PlaylistChainService(
        trackRepo,
        playlistRepo,
        new ListenBrainzClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 }),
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

  it('resolves and caches missing MusicBrainz MBID via recording-search with cleaned title fallback', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);

      // Seed track has NO mbid initially
      trackRepo.syncLibrarySnapshot([
        makeTrack('1', 'Fleetwood Mac', 'Dreams (2004 Remaster)', 'Rumours', null),
        makeTrack('2', 'Fleetwood Mac', 'The Chain', 'Rumours', null),
      ]);

      const searchQueries: string[] = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        if (url.pathname === '/recording-search/json') {
          const body = parseJsonBody<Array<{ query?: string }>>(init);
          const q = body[0]?.query ?? '';
          searchQueries.push(q);
          if (q === 'Dreams (2004 Remaster) Fleetwood Mac') {
            return jsonResponse([]);
          }
          return jsonResponse([
            {
              recording_mbid: 'mbid-dreams-resolved',
              recording_name: 'Dreams',
              artist_credit_name: 'Fleetwood Mac',
              release_name: 'Rumours',
            },
          ]);
        }
        if (url.pathname === '/similar-recordings/json') {
          return jsonResponse([
            {
              recording_mbid: 'mbid-the-chain',
              recording_name: 'The Chain',
              artist_credit_name: 'Fleetwood Mac',
              score: 455,
            },
          ]);
        }
        return jsonResponse([]);
      };

      const chainService = new PlaylistChainService(
        trackRepo,
        playlistRepo,
        new ListenBrainzClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 }),
        { requestDelayMs: 0 },
      );

      const res = await chainService.generatePlaylist({ seedRatingKey: '1', limit: 2 });
      assert.deepEqual(searchQueries, [
        'Dreams (2004 Remaster) Fleetwood Mac',
        'Dreams Fleetwood Mac',
      ]);
      assert.deepEqual(
        res.playlist.tracks.map((t) => t.ratingKey),
        ['1', '2'],
      );
      // Both seed MBID and matched candidate MBID should now be cached in SQLite
      assert.equal(trackRepo.getByRatingKey('1')?.mbid, 'mbid-dreams-resolved');
      assert.equal(trackRepo.getByRatingKey('2')?.mbid, 'mbid-the-chain');
    } finally {
      database.close();
    }
  });

  it('supports cancellation via AbortSignal and keeps the partial playlist draft locally', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);

      trackRepo.syncLibrarySnapshot([
        makeTrack('1', 'A', 'One', 'Album', 'mbid-1'),
        makeTrack('2', 'B', 'Two', 'Album', 'mbid-2'),
        makeTrack('3', 'C', 'Three', 'Album', 'mbid-3'),
      ]);

      const controller = new AbortController();
      let hopNum = 0;

      const mockFetch: typeof fetch = async () => {
        hopNum += 1;
        if (hopNum === 1) {
          return jsonResponse([
            {
              recording_mbid: 'mbid-2',
              recording_name: 'Two',
              artist_credit_name: 'B',
              score: 300,
            },
          ]);
        }
        return jsonResponse([
          {
            recording_mbid: 'mbid-3',
            recording_name: 'Three',
            artist_credit_name: 'C',
            score: 300,
          },
        ]);
      };

      const chainService = new PlaylistChainService(
        trackRepo,
        playlistRepo,
        new ListenBrainzClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 }),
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

  it('falls back to MLHD similar recordings, similar artists, and local Plex metadata when session similar-recordings misses', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);

      trackRepo.syncLibrarySnapshot([
        {
          ...makeTrack('1', 'Daft Punk', 'Digital Love', 'Discovery', 'mbid-digital-love'),
          artistMbid: 'artist-mbid-daft',
          genres: ['Electronic', 'French House'],
          styles: ['House'],
          moods: ['Upbeat'],
          year: 2001,
        },
        {
          ...makeTrack('2', 'Cassius', '1999', '1999', 'mbid-cassius-1999'),
          artistMbid: 'artist-mbid-cassius',
          genres: ['Electronic', 'French House'],
          year: 1999,
        },
        {
          ...makeTrack('3', 'Modjo', 'Lady (Hear Me Tonight)', 'Modjo', 'mbid-modjo-lady'),
          artistMbid: 'artist-mbid-modjo',
          genres: ['Electronic', 'French House'],
          year: 2000,
        },
        {
          ...makeTrack('4', 'Stardust', 'Music Sounds Better with You', 'Single', null),
          genres: ['Electronic', 'French House'],
          styles: ['House'],
          moods: ['Upbeat'],
          year: 1998,
        },
      ]);

      const mockFetch: typeof fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());

        if (url.pathname === '/similar-recordings/json') {
          // Session-based similar-recordings returns nothing
          return jsonResponse([]);
        }
        if (url.pathname === '/mlhd-similar-recordings/json') {
          const body = parseJsonBody<Array<{ recording_mbids?: string[] }>>(init);
          if (body[0]?.recording_mbids?.[0] === 'mbid-digital-love') {
            return jsonResponse([
              {
                recording_mbid: 'mbid-cassius-1999',
                recording_name: '1999',
                artist_credit_name: 'Cassius',
                score: 400,
              },
            ]);
          }
          return jsonResponse([]);
        }
        if (url.pathname === '/similar-artists/json') {
          const body = parseJsonBody<Array<{ artist_mbids?: string[] }>>(init);
          if (body[0]?.artist_mbids?.[0] === 'artist-mbid-cassius') {
            return jsonResponse([
              {
                artist_mbid: 'artist-mbid-modjo',
                name: 'Modjo',
                score: 500,
              },
            ]);
          }
          return jsonResponse([]);
        }
        return jsonResponse([]);
      };

      const chainService = new PlaylistChainService(
        trackRepo,
        playlistRepo,
        new ListenBrainzClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 }),
        { requestDelayMs: 0 },
      );

      const res = await chainService.generatePlaylist({
        seedRatingKey: '1',
        limit: 4,
        name: 'Tiered Fallback Radio',
      });

      assert.equal(res.stopReason, 'limit_reached');
      // 1 (seed) -> 2 (MLHD) -> 3 (similar-artists) -> 4 (local Plex metadata)
      assert.deepEqual(
        res.playlist.tracks.map((t) => t.ratingKey),
        ['1', '2', '3', '4'],
      );
    } finally {
      database.close();
    }
  });

  it('applies artist cooldown so the same artist is not clustered back-to-back when alternatives exist', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);

      trackRepo.syncLibrarySnapshot([
        makeTrack('1', 'Daft Punk', 'Digital Love', 'Discovery', 'mbid-1'),
        makeTrack('2', 'Daft Punk', 'Voyager', 'Discovery', 'mbid-2'),
        makeTrack('3', 'Justice', 'Genesis', 'Cross', 'mbid-3'),
      ]);

      const mockFetch: typeof fetch = async (input) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        if (url.pathname === '/similar-recordings/json') {
          return jsonResponse([
            {
              recording_mbid: 'mbid-2',
              recording_name: 'Voyager',
              artist_credit_name: 'Daft Punk',
              score: 500,
            },
            {
              recording_mbid: 'mbid-3',
              recording_name: 'Genesis',
              artist_credit_name: 'Justice',
              score: 450,
            },
          ]);
        }
        return jsonResponse([]);
      };

      const chainService = new PlaylistChainService(
        trackRepo,
        playlistRepo,
        new ListenBrainzClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 }),
        { requestDelayMs: 0, artistCooldown: 2 },
      );

      const res = await chainService.generatePlaylist({ seedRatingKey: '1', limit: 2 });
      // Skips Daft Punk (cooldown) and picks Justice first
      assert.deepEqual(
        res.playlist.tracks.map((t) => t.ratingKey),
        ['1', '3'],
      );
    } finally {
      database.close();
    }
  });

  it('continues chaining from the last track while preserving deduplication and artist cooldown', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);

      trackRepo.syncLibrarySnapshot([
        makeTrack('1', 'Daft Punk', 'Digital Love', 'Discovery', 'mbid-1'),
        makeTrack('2', 'Justice', 'D.A.N.C.E.', 'Cross', 'mbid-2'),
        makeTrack('2b', 'Justice', 'Genesis', 'Cross', 'mbid-2b'),
        makeTrack('3', 'Phoenix', 'Lisztomania', 'Wolfgang Amadeus Phoenix', 'mbid-3'),
        makeTrack('4', 'MGMT', 'Kids', 'Oracular Spectacular', 'mbid-4'),
      ]);

      const mockFetch: typeof fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        if (url.pathname === '/similar-recordings/json') {
          const body = parseJsonBody<Array<{ recording_mbids?: string[] }>>(init);
          const seedMbid = body[0]?.recording_mbids?.[0] ?? '';
          if (seedMbid === 'mbid-1') {
            return jsonResponse([
              { recording_mbid: 'mbid-2', recording_name: 'D.A.N.C.E.', artist_credit_name: 'Justice', score: 500 },
            ]);
          }
          if (seedMbid === 'mbid-2') {
            return jsonResponse([
              { recording_mbid: 'mbid-1', recording_name: 'Digital Love', artist_credit_name: 'Daft Punk', score: 500 },
              { recording_mbid: 'mbid-2b', recording_name: 'Genesis', artist_credit_name: 'Justice', score: 480 },
              { recording_mbid: 'mbid-3', recording_name: 'Lisztomania', artist_credit_name: 'Phoenix', score: 450 },
            ]);
          }
          if (seedMbid === 'mbid-3') {
            return jsonResponse([
              { recording_mbid: 'mbid-4', recording_name: 'Kids', artist_credit_name: 'MGMT', score: 420 },
            ]);
          }
        }
        return jsonResponse([]);
      };

      const chainService = new PlaylistChainService(
        trackRepo,
        playlistRepo,
        new ListenBrainzClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 }),
        { requestDelayMs: 0, artistCooldown: 2 },
      );

      const initial = await chainService.generatePlaylist({ seedRatingKey: '1', limit: 2 });
      assert.deepEqual(
        initial.playlist.tracks.map((t) => t.ratingKey),
        ['1', '2'],
      );

      const continued = await chainService.continuePlaylist({
        playlistId: initial.playlist.id,
        additionalTracks: 2,
      });

      assert.equal(continued.stopReason, 'limit_reached');
      assert.equal(continued.playlist.targetLimit, 4);
      assert.deepEqual(
        continued.playlist.tracks.map((t) => t.ratingKey),
        ['1', '2', '3', '4'],
      );
    } finally {
      database.close();
    }
  });

  it('falls back to earlier tracks on dead end when fallbackToEarlierTracks is enabled', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);

      trackRepo.syncLibrarySnapshot([
        { ...makeTrack('1', 'Daft Punk', 'Digital Love', 'Discovery', 'mbid-1'), year: null },
        { ...makeTrack('2', 'Justice', 'D.A.N.C.E.', 'Cross', 'mbid-2'), year: null },
        { ...makeTrack('3', 'Phoenix', 'Lisztomania', 'Wolfgang Amadeus Phoenix', 'mbid-3'), year: null },
      ]);

      const mockFetch: typeof fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        if (url.pathname === '/similar-recordings/json') {
          const body = parseJsonBody<Array<{ recording_mbids?: string[] }>>(init);
          const seedMbid = body[0]?.recording_mbids?.[0] ?? '';
          if (seedMbid === 'mbid-2') {
            return jsonResponse([]);
          }
          if (seedMbid === 'mbid-1') {
            return jsonResponse([
              { recording_mbid: 'mbid-3', recording_name: 'Lisztomania', artist_credit_name: 'Phoenix', score: 450 },
            ]);
          }
        }
        return jsonResponse([]);
      };

      const chainService = new PlaylistChainService(
        trackRepo,
        playlistRepo,
        new ListenBrainzClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 }),
        { requestDelayMs: 0, artistCooldown: 1 },
      );

      const created = playlistRepo.createPlaylist({
        name: 'Manual Draft',
        seedRatingKey: '1',
        targetLimit: 2,
      });
      playlistRepo.addLibraryTrack(created.id, trackRepo.getByRatingKey('1')!);
      playlistRepo.addLibraryTrack(created.id, trackRepo.getByRatingKey('2')!);

      const deadEndRes = await chainService.continuePlaylist({
        playlistId: created.id,
        targetLimit: 3,
        fallbackToEarlierTracks: false,
      });
      assert.equal(deadEndRes.stopReason, 'dead_end');
      assert.equal(deadEndRes.playlist.tracks.length, 2);

      const fallbackRes = await chainService.continuePlaylist({
        playlistId: created.id,
        targetLimit: 3,
        seedRatingKey: '2',
        fallbackToEarlierTracks: true,
      });
      assert.equal(fallbackRes.stopReason, 'limit_reached');
      assert.deepEqual(
        fallbackRes.playlist.tracks.map((t) => t.ratingKey),
        ['1', '2', '3'],
      );
    } finally {
      database.close();
    }
  });

  it('supports per-run artistCooldown including 0 to disable cooldown', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);
      trackRepo.syncLibrarySnapshot([
        makeTrack('1', 'Artist A', 'Song A1', 'Test Album', '00000000-0000-0000-0000-000000000001'),
        makeTrack('2', 'Artist A', 'Song A2', 'Test Album', '00000000-0000-0000-0000-000000000002'),
        makeTrack('3', 'Artist B', 'Song B1', 'Test Album', '00000000-0000-0000-0000-000000000003'),
      ]);

      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url.includes('similar-recordings')) {
          const body = parseJsonBody<Array<{ recording_mbids?: string[] }>>(init);
          const mbid = body[0]?.recording_mbids?.[0];
          if (mbid === '00000000-0000-0000-0000-000000000001') {
            return jsonResponse([
              { recording_mbid: '00000000-0000-0000-0000-000000000002', recording_name: 'Song A2', artist_credit_name: 'Artist A', score: 990 },
              { recording_mbid: '00000000-0000-0000-0000-000000000003', recording_name: 'Song B1', artist_credit_name: 'Artist B', score: 850 },
            ]);
          }
        }
        return jsonResponse([]);
      };

      const chainService = new PlaylistChainService(
        trackRepo,
        playlistRepo,
        new ListenBrainzClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 }),
        { requestDelayMs: 0 },
      );

      // Default cooldown (2) skips Song A2 and picks Song B1
      const withCooldown = await chainService.generatePlaylist({
        seedRatingKey: '1',
        limit: 2,
      });
      assert.deepEqual(withCooldown.playlist.tracks.map((t) => t.ratingKey), ['1', '3']);

      // Per-run artistCooldown: 0 disables cooldown and picks top-ranked Song A2 immediately
      const noCooldown = await chainService.generatePlaylist({
        seedRatingKey: '1',
        limit: 2,
        artistCooldown: 0,
      });
      assert.deepEqual(noCooldown.playlist.tracks.map((t) => t.ratingKey), ['1', '2']);
    } finally {
      database.close();
    }
  });

  it('filters candidates by genres, styles, moods, and year range', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);
      trackRepo.syncLibrarySnapshot([
        {
          ...makeTrack('1', 'Seed Artist', 'Seed Track', 'Test Album', '10000000-0000-0000-0000-000000000001'),
          genres: ['Electronic'],
          styles: ['Synthwave'],
          moods: ['Nocturnal'],
          year: 2011,
        },
        {
          ...makeTrack('2', 'Country Artist', 'Wrong Genre', 'Test Album', '10000000-0000-0000-0000-000000000002'),
          genres: ['Country'],
          styles: ['Acoustic'],
          moods: ['Sunny'],
          year: 2012,
        },
        {
          ...makeTrack('3', 'Retro Artist', 'Too Old', 'Test Album', '10000000-0000-0000-0000-000000000003'),
          genres: ['Electronic'],
          styles: ['Synthpop'],
          moods: ['Nocturnal'],
          year: 1984,
        },
        {
          ...makeTrack('4', 'Match Artist', 'Matching Track', 'Test Album', '10000000-0000-0000-0000-000000000004'),
          genres: ['Electronic'],
          styles: ['Synthwave'],
          moods: ['Nocturnal'],
          year: 2015,
        },
      ]);

      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes('similar-recordings')) {
          return jsonResponse([
            { recording_mbid: '10000000-0000-0000-0000-000000000002', recording_name: 'Wrong Genre', artist_credit_name: 'Country Artist', score: 990 },
            { recording_mbid: '10000000-0000-0000-0000-000000000003', recording_name: 'Too Old', artist_credit_name: 'Retro Artist', score: 950 },
            { recording_mbid: '10000000-0000-0000-0000-000000000004', recording_name: 'Matching Track', artist_credit_name: 'Match Artist', score: 880 },
          ]);
        }
        return jsonResponse([]);
      };

      const chainService = new PlaylistChainService(
        trackRepo,
        playlistRepo,
        new ListenBrainzClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 }),
        { requestDelayMs: 0 },
      );

      const res = await chainService.generatePlaylist({
        seedRatingKey: '1',
        limit: 2,
        filters: {
          genres: ['electronic'],
          moods: ['nocturnal'],
          yearMin: 2010,
          yearMax: 2020,
        },
      });

      assert.equal(res.stopReason, 'limit_reached');
      assert.equal(res.totalSkippedFiltered, 2);
      assert.deepEqual(res.playlist.tracks.map((t) => t.ratingKey), ['1', '4']);
    } finally {
      database.close();
    }
  });

  it('applies discoveryBias to sample deeper candidates and uses getDefaultControls', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);
      trackRepo.syncLibrarySnapshot([
        makeTrack('1', 'Artist 1', 'Seed', 'Test Album', '20000000-0000-0000-0000-000000000001'),
        makeTrack('2', 'Artist 2', 'Top Match', 'Test Album', '20000000-0000-0000-0000-000000000002'),
        makeTrack('3', 'Artist 3', 'Deep Cut', 'Test Album', '20000000-0000-0000-0000-000000000003'),
      ]);

      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes('similar-recordings')) {
          return jsonResponse([
            { recording_mbid: '20000000-0000-0000-0000-000000000002', recording_name: 'Top Match', artist_credit_name: 'Artist 2', score: 900 },
            { recording_mbid: '20000000-0000-0000-0000-000000000003', recording_name: 'Deep Cut', artist_credit_name: 'Artist 3', score: 850 },
          ]);
        }
        return jsonResponse([]);
      };

      const chainService = new PlaylistChainService(
        trackRepo,
        playlistRepo,
        new ListenBrainzClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 }),
        {
          requestDelayMs: 0,
          getDefaultControls: () => ({ discoveryBias: 1, artistCooldown: 2, similarLimit: 100 }),
          randomFn: () => 0.95,
        },
      );

      const res = await chainService.generatePlaylist({
        seedRatingKey: '1',
        limit: 2,
      });

      assert.deepEqual(res.playlist.tracks.map((t) => t.ratingKey), ['1', '3']);
    } finally {
      database.close();
    }
  });

  it('blends multiple seeds by interleaving hops with shared deduplication and dead-end resilience', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);
      trackRepo.syncLibrarySnapshot([
        makeTrack('1', 'Artist A1', 'Seed A', 'Album A', '30000000-0000-0000-0000-000000000001'),
        makeTrack('2', 'Artist B1', 'Seed B', 'Album B', '30000000-0000-0000-0000-000000000002'),
        makeTrack('3', 'Artist A2', 'Hop A1', 'Album A2', '30000000-0000-0000-0000-000000000003'),
        makeTrack('4', 'Artist B2', 'Hop B1', 'Album B2', '30000000-0000-0000-0000-000000000004'),
        makeTrack('5', 'Artist A3', 'Hop A2', 'Album A3', '30000000-0000-0000-0000-000000000005'),
      ]);

      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url.includes('similar-recordings')) {
          const body = parseJsonBody<Array<{ recording_mbids?: string[] }>>(init);
          const seedMbid = body[0]?.recording_mbids?.[0] ?? '';
          if (seedMbid === '30000000-0000-0000-0000-000000000001') {
            return jsonResponse([
              // Seed B is already in playlist, should be skipped via shared dedup
              { recording_mbid: '30000000-0000-0000-0000-000000000002', recording_name: 'Seed B', artist_credit_name: 'Artist B1', score: 990 },
              { recording_mbid: '30000000-0000-0000-0000-000000000003', recording_name: 'Hop A1', artist_credit_name: 'Artist A2', score: 900 },
            ]);
          }
          if (seedMbid === '30000000-0000-0000-0000-000000000002') {
            return jsonResponse([
              // Hop A1 was just added by Seed A stream, should be skipped via shared dedup
              { recording_mbid: '30000000-0000-0000-0000-000000000003', recording_name: 'Hop A1', artist_credit_name: 'Artist A2', score: 950 },
              { recording_mbid: '30000000-0000-0000-0000-000000000004', recording_name: 'Hop B1', artist_credit_name: 'Artist B2', score: 850 },
            ]);
          }
          if (seedMbid === '30000000-0000-0000-0000-000000000003') {
            return jsonResponse([
              { recording_mbid: '30000000-0000-0000-0000-000000000005', recording_name: 'Hop A2', artist_credit_name: 'Artist A3', score: 880 },
            ]);
          }
        }
        // Hop B1 has no similar tracks -> Seed B stream hits dead end, Seed A stream should continue
        return jsonResponse([]);
      };

      const chainService = new PlaylistChainService(
        trackRepo,
        playlistRepo,
        new ListenBrainzClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 }),
        { requestDelayMs: 0, artistCooldown: 2, discoveryBias: 0 },
      );

      const res = await chainService.generatePlaylist({
        seedRatingKeys: ['1', '2'],
        seedMode: 'blend',
        limit: 5,
      });

      assert.equal(res.stopReason, 'limit_reached');
      assert.equal(res.playlist.seedRatingKey, '1');
      assert.deepEqual(res.playlist.seedRatingKeys, ['1', '2']);
      assert.equal(res.playlist.seedMode, 'blend');
      assert.deepEqual(
        res.playlist.tracks.map((t) => t.ratingKey),
        ['1', '2', '3', '4', '5'],
      );
      assert.equal(res.playlist.tracks[2]?.sourceSeedRatingKey, '1');
      assert.equal(res.playlist.tracks[3]?.sourceSeedRatingKey, '2');
      assert.equal(res.playlist.tracks[4]?.sourceSeedRatingKey, '3');
    } finally {
      database.close();
    }
  });

  it('bridges from Seed A toward Seed B neighborhood and lands on Seed B', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);
      trackRepo.syncLibrarySnapshot([
        {
          ...makeTrack('1', 'Artist A', 'Start Track', 'Album A', '40000000-0000-0000-0000-000000000001'),
          genres: ['Electronic'],
          year: 2010,
        },
        {
          ...makeTrack('2', 'Artist X', 'Unrelated Detour', 'Album X', '40000000-0000-0000-0000-000000000002'),
          genres: ['Country'],
          year: 1990,
        },
        {
          ...makeTrack('3', 'Artist Bridge', 'Bridge Track', 'Album Br', '40000000-0000-0000-0000-000000000003'),
          genres: ['Synthwave'],
          moods: ['Nocturnal'],
          year: 2018,
        },
        {
          ...makeTrack('4', 'Artist B', 'Destination Track', 'Album B', '40000000-0000-0000-0000-000000000004'),
          genres: ['Synthwave'],
          moods: ['Nocturnal'],
          year: 2019,
        },
      ]);

      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url.includes('similar-recordings')) {
          const body = parseJsonBody<Array<{ recording_mbids?: string[] }>>(init);
          const seedMbid = body[0]?.recording_mbids?.[0] ?? '';
          if (seedMbid === '40000000-0000-0000-0000-000000000001') {
            // Unrelated Detour has higher raw score, but Bridge Track overlaps Seed B's neighborhood
            return jsonResponse([
              { recording_mbid: '40000000-0000-0000-0000-000000000002', recording_name: 'Unrelated Detour', artist_credit_name: 'Artist X', score: 900 },
              { recording_mbid: '40000000-0000-0000-0000-000000000003', recording_name: 'Bridge Track', artist_credit_name: 'Artist Bridge', score: 800 },
            ]);
          }
          if (seedMbid === '40000000-0000-0000-0000-000000000004') {
            // Seed B's similar recordings include Bridge Track
            return jsonResponse([
              { recording_mbid: '40000000-0000-0000-0000-000000000003', recording_name: 'Bridge Track', artist_credit_name: 'Artist Bridge', score: 950 },
            ]);
          }
        }
        return jsonResponse([]);
      };

      const chainService = new PlaylistChainService(
        trackRepo,
        playlistRepo,
        new ListenBrainzClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 }),
        { requestDelayMs: 0, artistCooldown: 0, discoveryBias: 0 },
      );

      const res = await chainService.generatePlaylist({
        seedRatingKeys: ['1', '4'],
        seedMode: 'bridge',
        limit: 3,
      });

      assert.equal(res.stopReason, 'limit_reached');
      assert.equal(res.playlist.seedMode, 'bridge');
      assert.deepEqual(res.playlist.seedRatingKeys, ['1', '4']);
      assert.deepEqual(
        res.playlist.tracks.map((t) => t.ratingKey),
        ['1', '3', '4'],
      );
      assert.equal(res.playlist.tracks[1]?.sourceSeedRatingKey, '1');
      assert.equal(res.playlist.tracks[2]?.sourceSeedRatingKey, null);
    } finally {
      database.close();
    }
  });

  it('auto-backtracks on dead ends up to configured backtrackDepth during generation', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);
      trackRepo.syncLibrarySnapshot([
        { ...makeTrack('1', 'Artist A', 'Seed One', 'Album 1', '50000000-0000-0000-0000-000000000001'), year: 1960 },
        { ...makeTrack('2', 'Artist B', 'Dead Branch', 'Album 2', '50000000-0000-0000-0000-000000000002'), year: 1980 },
        { ...makeTrack('3', 'Artist C', 'Leaf Dead End', 'Album 3', '50000000-0000-0000-0000-000000000003'), year: 2000 },
        { ...makeTrack('4', 'Artist D', 'Backtrack Branch', 'Album 4', '50000000-0000-0000-0000-000000000004'), year: 2020 },
      ]);

      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url.includes('similar-recordings')) {
          const body = parseJsonBody<Array<{ recording_mbids?: string[] }>>(init);
          const seedMbid = body[0]?.recording_mbids?.[0] ?? '';
          if (seedMbid === '50000000-0000-0000-0000-000000000001') {
            return jsonResponse([
              { recording_mbid: '50000000-0000-0000-0000-000000000002', recording_name: 'Dead Branch', artist_credit_name: 'Artist B', score: 900 },
              { recording_mbid: '50000000-0000-0000-0000-000000000004', recording_name: 'Backtrack Branch', artist_credit_name: 'Artist D', score: 800 },
            ]);
          }
          if (seedMbid === '50000000-0000-0000-0000-000000000002') {
            return jsonResponse([
              { recording_mbid: '50000000-0000-0000-0000-000000000003', recording_name: 'Leaf Dead End', artist_credit_name: 'Artist C', score: 850 },
            ]);
          }
        }
        return jsonResponse([]);
      };

      const chainService = new PlaylistChainService(
        trackRepo,
        playlistRepo,
        new ListenBrainzClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 }),
        { requestDelayMs: 0, artistCooldown: 0, discoveryBias: 0 },
      );

      // Depth 1 from track 3 only steps back to track 2 (which has no unused matches), so it stops
      const shallow = await chainService.generatePlaylist({
        seedRatingKey: '1',
        limit: 4,
        backtrackDepth: 1,
      });
      assert.equal(shallow.stopReason, 'dead_end');
      assert.deepEqual(
        shallow.playlist.tracks.map((t) => t.ratingKey),
        ['1', '2', '3'],
      );

      // Depth 2 steps back from track 3 -> track 2 -> track 1 and picks track 4
      const deep = await chainService.generatePlaylist({
        seedRatingKey: '1',
        limit: 4,
        backtrackDepth: 2,
      });
      assert.equal(deep.stopReason, 'limit_reached');
      assert.deepEqual(
        deep.playlist.tracks.map((t) => t.ratingKey),
        ['1', '2', '3', '4'],
      );
      assert.equal(deep.playlist.tracks[3]?.sourceSeedRatingKey, '1');
    } finally {
      database.close();
    }
  });

  it('swaps a chained track for the next-best unused ListenBrainz candidate from the same source seed', async () => {
    const database = new AppDatabase(':memory:');
    try {
      const trackRepo = new TrackRepo(database);
      const playlistRepo = new PlaylistRepo(database);
      trackRepo.syncLibrarySnapshot([
        { ...makeTrack('1', 'Artist A', 'Seed Track', 'Album 1', '60000000-0000-0000-0000-000000000001'), year: 1960 },
        { ...makeTrack('2', 'Artist B', 'Candidate One', 'Album 2', '60000000-0000-0000-0000-000000000002'), year: 1980 },
        { ...makeTrack('3', 'Artist C', 'Candidate Two', 'Album 3', '60000000-0000-0000-0000-000000000003'), year: 2000 },
        { ...makeTrack('4', 'Artist D', 'Candidate Three', 'Album 4', '60000000-0000-0000-0000-000000000004'), year: 2020 },
      ]);

      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url.includes('similar-recordings')) {
          const body = parseJsonBody<Array<{ recording_mbids?: string[] }>>(init);
          const seedMbid = body[0]?.recording_mbids?.[0] ?? '';
          if (seedMbid === '60000000-0000-0000-0000-000000000001') {
            return jsonResponse([
              { recording_mbid: '60000000-0000-0000-0000-000000000002', recording_name: 'Candidate One', artist_credit_name: 'Artist B', score: 900 },
              { recording_mbid: '60000000-0000-0000-0000-000000000003', recording_name: 'Candidate Two', artist_credit_name: 'Artist C', score: 800 },
              { recording_mbid: '60000000-0000-0000-0000-000000000004', recording_name: 'Candidate Three', artist_credit_name: 'Artist D', score: 700 },
            ]);
          }
        }
        return jsonResponse([]);
      };

      const chainService = new PlaylistChainService(
        trackRepo,
        playlistRepo,
        new ListenBrainzClient({ fetchFn: mockFetch, retryBaseDelayMs: 0 }),
        { requestDelayMs: 0, artistCooldown: 0, discoveryBias: 0 },
      );

      const generated = await chainService.generatePlaylist({
        seedRatingKey: '1',
        limit: 2,
      });
      const seedTrack = generated.playlist.tracks[0]!;
      const secondTrack = generated.playlist.tracks[1]!;
      assert.equal(secondTrack.ratingKey, '2');
      assert.equal(secondTrack.candidateRank, 1);

      // Seed track cannot be swapped
      await assert.rejects(
        () => chainService.swapTrack({ playlistId: generated.playlist.id, trackId: seedTrack.id }),
        /does not have a source seed/,
      );

      // First swap replaces Candidate One (rank 1) with Candidate Two (rank 2)
      const swap1 = await chainService.swapTrack({
        playlistId: generated.playlist.id,
        trackId: secondTrack.id,
      });
      assert.equal(swap1.previousTrack.ratingKey, '2');
      assert.equal(swap1.swappedTrack.ratingKey, '3');
      assert.equal(swap1.swappedTrack.candidateRank, 2);
      assert.equal(swap1.swappedTrack.sourceSeedRatingKey, '1');
      assert.equal(swap1.swappedTrack.position, 1);

      // Second swap replaces Candidate Two (rank 2) with Candidate Three (rank 3)
      const swap2 = await chainService.swapTrack({
        playlistId: generated.playlist.id,
        trackId: swap1.swappedTrack.id,
      });
      assert.equal(swap2.swappedTrack.ratingKey, '4');
      assert.equal(swap2.swappedTrack.candidateRank, 3);

      // Third swap has no more unused candidates
      await assert.rejects(
        () => chainService.swapTrack({ playlistId: generated.playlist.id, trackId: swap2.swappedTrack.id }),
        /No alternative unused candidates/,
      );
    } finally {
      database.close();
    }
  });
});
