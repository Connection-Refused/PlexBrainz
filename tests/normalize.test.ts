import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../server/db/database.js';
import { TrackRepo } from '../server/db/trackRepo.js';
import {
  buildCanonicalTrackKey,
  cleanTrackTitleForQuery,
  normalizeExact,
  normalizeLooseArtist,
  normalizeLooseTitle,
} from '../server/services/normalize.js';

describe('Track & Artist Normalization', () => {
  it('folds diacritics, punctuation, apostrophes, and ampersands cleanly', () => {
    assert.equal(normalizeExact('Beyoncé'), 'beyonce');
    assert.equal(normalizeExact('Sigur Rós'), 'sigur ros');
    assert.equal(normalizeExact('Simon & Garfunkel'), 'simon and garfunkel');
    assert.equal(normalizeExact('Florence + The Machine'), 'florence and the machine');
    assert.equal(normalizeExact("Don’t Stop Me Now!"), 'dont stop me now');
  });

  it('strips remaster, deluxe, radio edit, and featuring tags in loose title normalization', () => {
    assert.equal(
      cleanTrackTitleForQuery('Bohemian Rhapsody (2011 Remaster)'),
      'Bohemian Rhapsody',
    );
    assert.equal(
      cleanTrackTitleForQuery('Get Lucky (feat. Pharrell Williams) - Radio Edit'),
      'Get Lucky',
    );
    assert.equal(normalizeLooseTitle('Heroes - 2017 Remaster'), 'heroes');
    assert.equal(normalizeLooseTitle('Dreams [Deluxe Edition]'), 'dreams');
    assert.equal(normalizeLooseTitle('Midnight City (Explicit)'), 'midnight city');
    // Meaningful alternate versions remain intact in exact normalization
    assert.equal(normalizeExact('Everlong (Acoustic)'), 'everlong acoustic');
  });

  it('strips leading "The " and featuring suffixes in loose artist normalization', () => {
    assert.equal(normalizeLooseArtist('The Beatles'), 'beatles');
    assert.equal(normalizeLooseArtist('Daft Punk feat. Julian Casablancas'), 'daft punk');
    assert.equal(normalizeLooseArtist('The Strokes'), normalizeLooseArtist('Strokes'));
  });

  it('produces identical canonical keys across remaster/article variants', () => {
    const a = buildCanonicalTrackKey('The Queen', 'Bohemian Rhapsody (2011 Remaster)');
    const b = buildCanonicalTrackKey('Queen', 'Bohemian Rhapsody');
    assert.equal(a, b);
  });
});

describe('TrackRepo tiered matching', () => {
  it('prefers exact normalized match over loose match and supports edition/article fallbacks', () => {
    const database = new AppDatabase(':memory:');
    try {
      const repo = new TrackRepo(database);
      repo.syncLibrarySnapshot([
        {
          ratingKey: '101',
          sectionId: '1',
          title: 'Bohemian Rhapsody (2011 Remaster)',
          artist: 'Queen',
          albumArtist: 'Queen',
          album: 'A Night at the Opera',
          durationMs: 354000,
          trackNumber: 11,
          discNumber: 1,
          year: 1975,
          thumb: null,
        },
        {
          ratingKey: '102',
          sectionId: '1',
          title: 'Reptilia',
          artist: 'The Strokes',
          albumArtist: 'The Strokes',
          album: 'Room on Fire',
          durationMs: 219000,
          trackNumber: 2,
          discNumber: 1,
          year: 2003,
          thumb: null,
        },
        {
          ratingKey: '103',
          sectionId: '1',
          title: 'Instant Crush (feat. Julian Casablancas)',
          artist: 'Daft Punk',
          albumArtist: 'Daft Punk',
          album: 'Random Access Memories',
          durationMs: 337000,
          trackNumber: 5,
          discNumber: 1,
          year: 2013,
          thumb: null,
        },
        {
          ratingKey: '104',
          sectionId: '1',
          title: 'Instant Crush',
          artist: 'Daft Punk',
          albumArtist: 'Daft Punk',
          album: 'Random Access Memories (Clean)',
          durationMs: 337000,
          trackNumber: 5,
          discNumber: 1,
          year: 2013,
          thumb: null,
        },
        {
          ratingKey: '105',
          sectionId: '1',
          title: 'Svefn-g-englar',
          artist: 'Sigur Rós',
          albumArtist: 'Sigur Rós',
          album: 'Ágætis byrjun',
          durationMs: 604000,
          trackNumber: 2,
          discNumber: 1,
          year: 1999,
          thumb: null,
        },
      ]);

      // Loose title match finds remastered Plex copy
      const queen = repo.findMatch('Queen', 'Bohemian Rhapsody');
      assert.equal(queen?.ratingKey, '101');

      // Leading "The " mismatch handled by loose artist tier
      const strokes = repo.findMatch('Strokes', 'Reptilia');
      assert.equal(strokes?.ratingKey, '102');

      // Exact title wins over feat. variant when both exist
      const exactDaft = repo.findMatch('Daft Punk', 'Instant Crush');
      assert.equal(exactDaft?.ratingKey, '104');

      // Excluding ratingKey 104 falls back to 103
      const fallbackDaft = repo.findMatch('Daft Punk', 'Instant Crush', new Set(['104']));
      assert.equal(fallbackDaft?.ratingKey, '103');

      // Diacritic folding matches plain ASCII ListenBrainz name
      const sigur = repo.findMatch('Sigur Ros', 'Svefn-g-englar');
      assert.equal(sigur?.ratingKey, '105');

      // Non-existent track returns null
      assert.equal(repo.findMatch('Unknown Artist', 'Ghost Song'), null);
    } finally {
      database.close();
    }
  });
});
