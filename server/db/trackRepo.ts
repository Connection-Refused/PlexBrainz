import type { AppDatabase } from './database.js';
import {
  normalizeExact,
  normalizeLooseArtist,
  normalizeLooseTitle,
} from '../services/normalize.js';
import type { LibraryFilterOptions, LibraryTrack, SyncRunRecord } from '../../shared/types.js';

export interface UpsertTrackInput {
  ratingKey: string;
  sectionId: string;
  title: string;
  artist: string;
  albumArtist: string;
  album: string;
  durationMs: number;
  trackNumber: number | null;
  discNumber: number | null;
  year: number | null;
  thumb: string | null;
  mbid?: string | null;
  artistMbid?: string | null;
  genres?: string[];
  styles?: string[];
  moods?: string[];
  grandparentRatingKey?: string | null;
}

interface TrackRow {
  rating_key: string;
  section_id: string;
  title: string;
  artist: string;
  album_artist: string;
  album: string;
  duration_ms: number;
  track_number: number | null;
  disc_number: number | null;
  year: number | null;
  thumb: string | null;
  mbid: string | null;
  artist_mbid: string | null;
  genres: string;
  styles: string;
  moods: string;
  synced_at: string;
}

interface SyncRunRow {
  id: number;
  started_at: string;
  finished_at: string | null;
  status: 'running' | 'success' | 'error';
  tracks_synced: number;
  tracks_removed: number;
  sections_synced: string;
  error_message: string | null;
}

function parseTagArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((item) => item.length > 0);
  } catch {
    return [];
  }
}

function normalizeTagList(tags?: string[]): string[] {
  if (!tags || tags.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of tags) {
    const trimmed = tag.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function mapTrackRow(row: TrackRow): LibraryTrack {
  return {
    ratingKey: String(row.rating_key),
    sectionId: String(row.section_id),
    title: String(row.title),
    artist: String(row.artist),
    albumArtist: String(row.album_artist),
    album: String(row.album),
    durationMs: Number(row.duration_ms) || 0,
    trackNumber: row.track_number !== null && row.track_number !== undefined ? Number(row.track_number) : null,
    discNumber: row.disc_number !== null && row.disc_number !== undefined ? Number(row.disc_number) : null,
    year: row.year !== null && row.year !== undefined ? Number(row.year) : null,
    thumb: row.thumb ? String(row.thumb) : null,
    mbid: row.mbid ? String(row.mbid) : null,
    artistMbid: row.artist_mbid ? String(row.artist_mbid) : null,
    genres: parseTagArray(row.genres),
    styles: parseTagArray(row.styles),
    moods: parseTagArray(row.moods),
    syncedAt: String(row.synced_at),
  };
}

function mapSyncRunRow(row: SyncRunRow): SyncRunRecord {
  let sections: string[] = [];
  try {
    const parsed = JSON.parse(row.sections_synced);
    if (Array.isArray(parsed)) sections = parsed.map(String);
  } catch {
    sections = [];
  }
  return {
    id: Number(row.id),
    startedAt: String(row.started_at),
    finishedAt: row.finished_at ? String(row.finished_at) : null,
    status: row.status,
    tracksSynced: Number(row.tracks_synced) || 0,
    tracksRemoved: Number(row.tracks_removed) || 0,
    sectionsSynced: sections,
    errorMessage: row.error_message ? String(row.error_message) : null,
  };
}

function buildFtsQuery(raw: string): string | null {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'*^:()+-]/g, '').trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t}"*`).join(' AND ');
}

export class TrackRepo {
  constructor(private readonly database: AppDatabase) {}

  /**
   * Atomically replaces the cached library tracks with the latest snapshot
   * from Plex, pruning tracks removed from Plex or deselected sections.
   */
  syncLibrarySnapshot(
    tracks: UpsertTrackInput[],
    syncedAt: string = new Date().toISOString(),
  ): { upserted: number; removed: number } {
    return this.database.transaction(() => {
      const upsertStmt = this.database.db.prepare(`
        INSERT INTO tracks (
          rating_key, section_id, title, artist, album_artist, album,
          duration_ms, track_number, disc_number, year, thumb, mbid,
          artist_mbid, genres, styles, moods,
          norm_artist, norm_album_artist, norm_title,
          loose_artist, loose_album_artist, loose_title,
          synced_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?,
          ?
        )
        ON CONFLICT(rating_key) DO UPDATE SET
          section_id = excluded.section_id,
          title = excluded.title,
          artist = excluded.artist,
          album_artist = excluded.album_artist,
          album = excluded.album,
          duration_ms = excluded.duration_ms,
          track_number = excluded.track_number,
          disc_number = excluded.disc_number,
          year = excluded.year,
          thumb = excluded.thumb,
          mbid = COALESCE(excluded.mbid, tracks.mbid),
          artist_mbid = COALESCE(excluded.artist_mbid, tracks.artist_mbid),
          genres = excluded.genres,
          styles = excluded.styles,
          moods = excluded.moods,
          norm_artist = excluded.norm_artist,
          norm_album_artist = excluded.norm_album_artist,
          norm_title = excluded.norm_title,
          loose_artist = excluded.loose_artist,
          loose_album_artist = excluded.loose_album_artist,
          loose_title = excluded.loose_title,
          synced_at = excluded.synced_at
      `);

      for (const track of tracks) {
        const artist = track.artist.trim() || track.albumArtist.trim() || 'Unknown Artist';
        const albumArtist = track.albumArtist.trim() || artist;
        const title = track.title.trim();
        const album = track.album.trim();
        const mbid = track.mbid?.trim().toLowerCase() || null;
        const artistMbid = track.artistMbid?.trim().toLowerCase() || null;
        const genres = JSON.stringify(normalizeTagList(track.genres));
        const styles = JSON.stringify(normalizeTagList(track.styles));
        const moods = JSON.stringify(normalizeTagList(track.moods));

        upsertStmt.run(
          track.ratingKey,
          track.sectionId,
          title,
          artist,
          albumArtist,
          album,
          Math.max(0, Math.floor(track.durationMs || 0)),
          track.trackNumber,
          track.discNumber,
          track.year,
          track.thumb,
          mbid,
          artistMbid,
          genres,
          styles,
          moods,
          normalizeExact(artist),
          normalizeExact(albumArtist),
          normalizeExact(title),
          normalizeLooseArtist(artist),
          normalizeLooseArtist(albumArtist),
          normalizeLooseTitle(title),
          syncedAt,
        );
      }

      const deleteResult = this.database.db
        .prepare('DELETE FROM tracks WHERE synced_at != ?')
        .run(syncedAt);

      return {
        upserted: tracks.length,
        removed: Number(deleteResult.changes) || 0,
      };
    });
  }

  getByRatingKey(ratingKey: string): LibraryTrack | null {
    const row = this.database.db
      .prepare('SELECT * FROM tracks WHERE rating_key = ?')
      .get(ratingKey) as TrackRow | undefined;
    return row ? mapTrackRow(row) : null;
  }

  getByRatingKeys(ratingKeys: string[]): Map<string, LibraryTrack> {
    const result = new Map<string, LibraryTrack>();
    const unique = Array.from(new Set(ratingKeys.filter(Boolean)));
    if (unique.length === 0) return result;

    const chunkSize = 500;
    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.database.db
        .prepare(`SELECT * FROM tracks WHERE rating_key IN (${placeholders})`)
        .all(...chunk) as unknown as TrackRow[];
      for (const row of rows) {
        const mapped = mapTrackRow(row);
        result.set(mapped.ratingKey, mapped);
      }
    }
    return result;
  }

  setMbid(ratingKey: string, mbid: string | null): void {
    const normalized = mbid?.trim().toLowerCase() || null;
    this.database.db
      .prepare('UPDATE tracks SET mbid = ? WHERE rating_key = ?')
      .run(normalized, ratingKey);
  }

  setArtistMbid(artistName: string, artistMbid: string | null): void {
    const normalized = artistMbid?.trim().toLowerCase() || null;
    const normArtist = normalizeExact(artistName);
    if (!normArtist) return;
    this.database.db
      .prepare('UPDATE tracks SET artist_mbid = ? WHERE norm_artist = ? OR norm_album_artist = ?')
      .run(normalized, normArtist, normArtist);
  }

  findTracksByArtist(
    params: { artistMbid?: string | null; artistName?: string | null },
    excludeRatingKeys?: ReadonlySet<string>,
    limit = 20,
  ): LibraryTrack[] {
    const mbid = params.artistMbid?.trim().toLowerCase() || '';
    const artistName = params.artistName?.trim() || '';
    const normArtist = artistName ? normalizeExact(artistName) : '';
    const looseArtist = artistName ? normalizeLooseArtist(artistName) : '';

    let rows: TrackRow[] = [];
    if (mbid) {
      rows = this.database.db
        .prepare('SELECT * FROM tracks WHERE artist_mbid = ? ORDER BY rating_key ASC LIMIT ?')
        .all(mbid, limit * 3) as unknown as TrackRow[];
    }
    if (rows.length === 0 && normArtist) {
      rows = this.database.db
        .prepare(
          `SELECT * FROM tracks
           WHERE norm_artist = ? OR norm_album_artist = ?
           ORDER BY rating_key ASC LIMIT ?`,
        )
        .all(normArtist, normArtist, limit * 3) as unknown as TrackRow[];
    }
    if (rows.length === 0 && looseArtist) {
      rows = this.database.db
        .prepare(
          `SELECT * FROM tracks
           WHERE loose_artist = ? OR loose_album_artist = ?
           ORDER BY rating_key ASC LIMIT ?`,
        )
        .all(looseArtist, looseArtist, limit * 3) as unknown as TrackRow[];
    }

    const results: LibraryTrack[] = [];
    for (const row of rows) {
      if (excludeRatingKeys && excludeRatingKeys.has(String(row.rating_key))) continue;
      results.push(mapTrackRow(row));
      if (results.length >= limit) break;
    }
    return results;
  }

  /**
   * Finds local tracks that share genres, styles, moods, or era (`year`) with `seed`.
   * Returns scored candidates sorted from highest similarity to lowest.
   */
  findTracksByMetadataSimilarity(
    seed: LibraryTrack,
    excludeRatingKeys?: ReadonlySet<string>,
    limit = 30,
  ): Array<{ track: LibraryTrack; score: number }> {
    const seedGenres = new Set(seed.genres.map((g) => g.toLowerCase()));
    const seedStyles = new Set(seed.styles.map((s) => s.toLowerCase()));
    const seedMoods = new Set(seed.moods.map((m) => m.toLowerCase()));
    const hasTags = seedGenres.size > 0 || seedStyles.size > 0 || seedMoods.size > 0;

    // Build a targeted SQL pre-filter when tags or year exist so we don't scan 150k rows unnecessarily
    let rows: TrackRow[] = [];
    if (hasTags) {
      const conditions: string[] = [];
      const params: Array<string | number> = [];
      for (const g of seedGenres) {
        conditions.push('LOWER(genres) LIKE ?');
        params.push(`%"${g.replace(/"/g, '')}"%`);
      }
      for (const s of seedStyles) {
        conditions.push('LOWER(styles) LIKE ?');
        params.push(`%"${s.replace(/"/g, '')}"%`);
      }
      for (const m of seedMoods) {
        conditions.push('LOWER(moods) LIKE ?');
        params.push(`%"${m.replace(/"/g, '')}"%`);
      }
      if (conditions.length > 0) {
        rows = this.database.db
          .prepare(`SELECT * FROM tracks WHERE ${conditions.join(' OR ')} LIMIT 1500`)
          .all(...params) as unknown as TrackRow[];
      }
    }

    if (rows.length === 0 && seed.year !== null) {
      rows = this.database.db
        .prepare('SELECT * FROM tracks WHERE year BETWEEN ? AND ? LIMIT 1000')
        .all(seed.year - 10, seed.year + 10) as unknown as TrackRow[];
    }

    if (rows.length === 0) {
      return [];
    }

    const seedNormArtist = normalizeExact(seed.artist);
    const scored: Array<{ track: LibraryTrack; score: number }> = [];

    for (const row of rows) {
      const key = String(row.rating_key);
      if (key === seed.ratingKey || excludeRatingKeys?.has(key)) continue;

      const cand = mapTrackRow(row);
      let score = 0;

      for (const g of cand.genres) {
        if (seedGenres.has(g.toLowerCase())) score += 3.0;
      }
      for (const s of cand.styles) {
        if (seedStyles.has(s.toLowerCase())) score += 2.5;
      }
      for (const m of cand.moods) {
        if (seedMoods.has(m.toLowerCase())) score += 2.0;
      }

      if (seed.year !== null && cand.year !== null) {
        const diff = Math.abs(seed.year - cand.year);
        if (diff <= 3) score += 2.0;
        else if (diff <= 8) score += 1.2;
        else if (diff <= 15) score += 0.5;
      }

      if (score <= 0) continue;

      // Prefer discovering other artists over staying on the exact same artist
      if (normalizeExact(cand.artist) === seedNormArtist) {
        score *= 0.6;
      }

      scored.push({ track: cand, score });
    }

    scored.sort((a, b) => b.score - a.score || a.track.ratingKey.localeCompare(b.track.ratingKey));
    return scored.slice(0, limit);
  }

  findByMbid(mbid: string, excludeRatingKeys?: ReadonlySet<string>): LibraryTrack | null {
    const normalized = mbid.trim().toLowerCase();
    if (!normalized) return null;
    const rows = this.database.db
      .prepare(
        `SELECT * FROM tracks
         WHERE mbid = ?
         ORDER BY rating_key ASC`,
      )
      .all(normalized) as unknown as TrackRow[];
    for (const row of rows) {
      if (!excludeRatingKeys || !excludeRatingKeys.has(String(row.rating_key))) {
        return mapTrackRow(row);
      }
    }
    return null;
  }

  /**
   * Matches a ListenBrainz candidate `(artist, title)` against the local Plex SQLite
   * index using tiered exact-then-loose normalized matching.
   */
  findMatch(
    artist: string,
    title: string,
    excludeRatingKeys?: ReadonlySet<string>,
  ): LibraryTrack | null {
    const normArtist = normalizeExact(artist);
    const normTitle = normalizeExact(title);
    const looseArtist = normalizeLooseArtist(artist);
    const looseTitle = normalizeLooseTitle(title);

    if (!normArtist || !normTitle) {
      return null;
    }

    const pickFirstAvailable = (rows: TrackRow[]): LibraryTrack | null => {
      for (const row of rows) {
        if (!excludeRatingKeys || !excludeRatingKeys.has(String(row.rating_key))) {
          return mapTrackRow(row);
        }
      }
      return null;
    };

    // Tier 1: Exact normalized track artist + exact normalized title
    const exactRows = this.database.db
      .prepare(
        `SELECT * FROM tracks
         WHERE norm_artist = ? AND norm_title = ?
         ORDER BY rating_key ASC`,
      )
      .all(normArtist, normTitle) as unknown as TrackRow[];
    const tier1 = pickFirstAvailable(exactRows);
    if (tier1) return tier1;

    // Tier 2: Exact normalized album artist + exact normalized title
    const albumExactRows = this.database.db
      .prepare(
        `SELECT * FROM tracks
         WHERE norm_album_artist = ? AND norm_title = ?
         ORDER BY rating_key ASC`,
      )
      .all(normArtist, normTitle) as unknown as TrackRow[];
    const tier2 = pickFirstAvailable(albumExactRows);
    if (tier2) return tier2;

    // Tier 3: Exact normalized artist + loose normalized title (handles remasters/deluxe tags)
    const exactArtistLooseTitleRows = this.database.db
      .prepare(
        `SELECT * FROM tracks
         WHERE (norm_artist = ? OR norm_album_artist = ?) AND loose_title = ?
         ORDER BY rating_key ASC`,
      )
      .all(normArtist, normArtist, looseTitle) as unknown as TrackRow[];
    const tier3 = pickFirstAvailable(exactArtistLooseTitleRows);
    if (tier3) return tier3;

    // Tier 4: Loose normalized artist + loose normalized title (handles "The " / "feat.")
    const looseRows = this.database.db
      .prepare(
        `SELECT * FROM tracks
         WHERE (loose_artist = ? OR loose_album_artist = ?) AND loose_title = ?
         ORDER BY rating_key ASC`,
      )
      .all(looseArtist, looseArtist, looseTitle) as unknown as TrackRow[];
    return pickFirstAvailable(looseRows);
  }

  searchTracks(
    query: string,
    limit = 30,
    offset = 0,
  ): { tracks: LibraryTrack[]; total: number } {
    const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 100);
    const safeOffset = Math.max(0, Math.floor(offset));
    const trimmed = query.trim();

    if (!trimmed) {
      const countRow = this.database.db
        .prepare('SELECT COUNT(*) AS total FROM tracks')
        .get() as { total: number };
      const rows = this.database.db
        .prepare(
          `SELECT * FROM tracks
           ORDER BY artist COLLATE NOCASE ASC, album COLLATE NOCASE ASC,
                    COALESCE(disc_number, 0) ASC, COALESCE(track_number, 0) ASC,
                    title COLLATE NOCASE ASC
           LIMIT ? OFFSET ?`,
        )
        .all(safeLimit, safeOffset) as unknown as TrackRow[];

      return {
        tracks: rows.map(mapTrackRow),
        total: Number(countRow?.total) || 0,
      };
    }

    const ftsQuery = buildFtsQuery(trimmed);
    if (ftsQuery) {
      const countRow = this.database.db
        .prepare(
          `SELECT COUNT(*) AS total
           FROM tracks_fts
           WHERE tracks_fts MATCH ?`,
        )
        .get(ftsQuery) as { total: number };
      const total = Number(countRow?.total) || 0;

      if (total > 0) {
        const rows = this.database.db
          .prepare(
            `SELECT t.*
             FROM tracks_fts f
             JOIN tracks t ON t.rowid = f.rowid
             WHERE tracks_fts MATCH ?
             ORDER BY bm25(tracks_fts, 2.0, 1.5, 1.0), t.artist COLLATE NOCASE ASC, t.title COLLATE NOCASE ASC
             LIMIT ? OFFSET ?`,
          )
          .all(ftsQuery, safeLimit, safeOffset) as unknown as TrackRow[];

        return {
          tracks: rows.map(mapTrackRow),
          total,
        };
      }
    }

    // Fallback to normalized LIKE search (helps with diacritics/punctuation queries)
    const norm = normalizeExact(trimmed);
    const pattern = `%${norm || trimmed.toLowerCase()}%`;
    const countRow = this.database.db
      .prepare(
        `SELECT COUNT(*) AS total FROM tracks
         WHERE norm_title LIKE ? OR norm_artist LIKE ? OR LOWER(album) LIKE ?`,
      )
      .get(pattern, pattern, pattern) as { total: number };

    const rows = this.database.db
      .prepare(
        `SELECT * FROM tracks
         WHERE norm_title LIKE ? OR norm_artist LIKE ? OR LOWER(album) LIKE ?
         ORDER BY artist COLLATE NOCASE ASC, title COLLATE NOCASE ASC
         LIMIT ? OFFSET ?`,
      )
      .all(pattern, pattern, pattern, safeLimit, safeOffset) as unknown as TrackRow[];

    return {
      tracks: rows.map(mapTrackRow),
      total: Number(countRow?.total) || 0,
    };
  }

  getFilterOptions(): LibraryFilterOptions {
    const collectTags = (column: 'genres' | 'styles' | 'moods'): string[] => {
      const rows = this.database.db
        .prepare(`SELECT DISTINCT ${column} AS raw FROM tracks WHERE ${column} != '[]' AND ${column} IS NOT NULL`)
        .all() as Array<{ raw: string }>;
      const map = new Map<string, string>();
      for (const row of rows) {
        for (const tag of parseTagArray(row.raw)) {
          const key = tag.toLowerCase();
          if (!map.has(key)) {
            map.set(key, tag);
          }
        }
      }
      return Array.from(map.values()).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    };

    const yearRow = this.database.db
      .prepare('SELECT MIN(year) AS year_min, MAX(year) AS year_max FROM tracks WHERE year IS NOT NULL')
      .get() as { year_min: number | null; year_max: number | null } | undefined;

    return {
      genres: collectTags('genres'),
      styles: collectTags('styles'),
      moods: collectTags('moods'),
      yearMin: yearRow?.year_min !== null && yearRow?.year_min !== undefined ? Number(yearRow.year_min) : null,
      yearMax: yearRow?.year_max !== null && yearRow?.year_max !== undefined ? Number(yearRow.year_max) : null,
    };
  }

  getTagsForRatingKeys(ratingKeys: string[]): {
    genres: string[];
    styles: string[];
    moods: string[];
  } {
    const uniqueKeys = Array.from(new Set(ratingKeys.map((k) => k.trim()).filter(Boolean)));
    if (uniqueKeys.length === 0) {
      return { genres: [], styles: [], moods: [] };
    }

    const genreMap = new Map<string, string>();
    const styleMap = new Map<string, string>();
    const moodMap = new Map<string, string>();

    const addTags = (target: Map<string, string>, raw: string | null | undefined) => {
      for (const tag of parseTagArray(raw)) {
        const key = tag.toLowerCase();
        if (!target.has(key)) {
          target.set(key, tag);
        }
      }
    };

    const chunkSize = 500;
    for (let i = 0; i < uniqueKeys.length; i += chunkSize) {
      const chunk = uniqueKeys.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.database.db
        .prepare(`SELECT genres, styles, moods FROM tracks WHERE rating_key IN (${placeholders})`)
        .all(...chunk) as Array<{ genres: string; styles: string; moods: string }>;
      for (const row of rows) {
        addTags(genreMap, row.genres);
        addTags(styleMap, row.styles);
        addTags(moodMap, row.moods);
      }
    }

    const sortTags = (map: Map<string, string>) =>
      Array.from(map.values()).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));

    return {
      genres: sortTags(genreMap),
      styles: sortTags(styleMap),
      moods: sortTags(moodMap),
    };
  }

  getStats(): { totalTracks: number; totalArtists: number; totalAlbums: number } {
    const row = this.database.db
      .prepare(
        `SELECT
           COUNT(*) AS total_tracks,
           COUNT(DISTINCT norm_artist) AS total_artists,
           COUNT(DISTINCT norm_album_artist || '::' || LOWER(album)) AS total_albums
         FROM tracks`,
      )
      .get() as { total_tracks: number; total_artists: number; total_albums: number };

    return {
      totalTracks: Number(row?.total_tracks) || 0,
      totalArtists: Number(row?.total_artists) || 0,
      totalAlbums: Number(row?.total_albums) || 0,
    };
  }

  startSyncRun(sections: string[], startedAt: string = new Date().toISOString()): number {
    const result = this.database.db
      .prepare(
        `INSERT INTO sync_runs (started_at, status, sections_synced)
         VALUES (?, 'running', ?)`,
      )
      .run(startedAt, JSON.stringify(sections));
    return Number(result.lastInsertRowid);
  }

  completeSyncRun(
    id: number,
    result: {
      status: 'success' | 'error';
      tracksSynced?: number;
      tracksRemoved?: number;
      sectionsSynced?: string[];
      errorMessage?: string | null;
      finishedAt?: string;
    },
  ): void {
    const finishedAt = result.finishedAt ?? new Date().toISOString();
    this.database.db
      .prepare(
        `UPDATE sync_runs
         SET finished_at = ?,
             status = ?,
             tracks_synced = COALESCE(?, tracks_synced),
             tracks_removed = COALESCE(?, tracks_removed),
             sections_synced = COALESCE(?, sections_synced),
             error_message = ?
         WHERE id = ?`,
      )
      .run(
        finishedAt,
        result.status,
        result.tracksSynced ?? null,
        result.tracksRemoved ?? null,
        result.sectionsSynced ? JSON.stringify(result.sectionsSynced) : null,
        result.errorMessage ?? null,
        id,
      );
  }

  getLastSyncRun(): SyncRunRecord | null {
    const row = this.database.db
      .prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1')
      .get() as SyncRunRow | undefined;
    return row ? mapSyncRunRow(row) : null;
  }

  getRecentSyncRuns(limit = 10): SyncRunRecord[] {
    const rows = this.database.db
      .prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Math.min(limit, 50))) as unknown as SyncRunRow[];
    return rows.map(mapSyncRunRow);
  }
}
