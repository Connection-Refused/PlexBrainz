import type { AppDatabase } from './database.js';
import type {
  ChainStopReason,
  LibraryTrack,
  MissingTrackRecord,
  PlaylistDetail,
  PlaylistScheduleMode,
  PlaylistScheduleStatus,
  PlaylistStatus,
  PlaylistSummary,
  PlaylistTrack,
  SeedChainMode,
  UpdatePlaylistScheduleRequest,
} from '../../shared/types.js';

export interface CreatePlaylistInput {
  name: string;
  seedRatingKey: string | null;
  seedRatingKeys?: string[];
  seedMode?: SeedChainMode | null;
  targetLimit: number;
  status?: PlaylistStatus;
}

export interface AppendPlaylistTrackInput {
  ratingKey: string;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  thumb: string | null;
  matchScore: number | null;
  sourceSeedRatingKey: string | null;
  candidateRank: number | null;
}

interface PlaylistSummaryRow {
  id: number;
  name: string;
  seed_rating_key: string | null;
  seed_rating_keys: string | null;
  seed_mode: SeedChainMode | null;
  target_limit: number;
  status: PlaylistStatus;
  stop_reason: ChainStopReason | null;
  plex_playlist_id: string | null;
  plex_synced_at: string | null;
  schedule_interval_minutes: number | null;
  schedule_mode: PlaylistScheduleMode | null;
  schedule_rotate_count: number | null;
  schedule_auto_sync: number | null;
  schedule_last_run_at: string | null;
  schedule_last_status: PlaylistScheduleStatus | null;
  schedule_last_error: string | null;
  schedule_next_run_at: string | null;
  track_count: number;
  total_duration_ms: number;
  created_at: string;
  updated_at: string;
}

interface PlaylistTrackRow {
  id: number;
  playlist_id: number;
  position: number;
  rating_key: string;
  title: string;
  artist: string;
  album: string;
  duration_ms: number;
  thumb: string | null;
  match_score: number | null;
  source_seed_rating_key: string | null;
  candidate_rank: number | null;
}

function parseSeedRatingKeys(raw: string | null | undefined, primarySeed: string | null): string[] {
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const list = parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
        if (list.length > 0) return list;
      }
    } catch {
      // Ignore malformed JSON and fall back to primary seed
    }
  }
  return primarySeed ? [primarySeed] : [];
}

function mapSummaryRow(row: PlaylistSummaryRow): PlaylistSummary {
  const seedRatingKey = row.seed_rating_key ? String(row.seed_rating_key) : null;
  const seedRatingKeys = parseSeedRatingKeys(row.seed_rating_keys, seedRatingKey);
  const seedMode: SeedChainMode | null =
    row.seed_mode ?? (seedRatingKeys.length > 1 ? 'blend' : seedRatingKey ? 'single' : null);

  return {
    id: Number(row.id),
    name: String(row.name),
    seedRatingKey,
    seedRatingKeys,
    seedMode,
    targetLimit: Number(row.target_limit),
    status: row.status,
    stopReason: row.stop_reason ?? null,
    plexPlaylistId: row.plex_playlist_id ? String(row.plex_playlist_id) : null,
    plexSyncedAt: row.plex_synced_at ? String(row.plex_synced_at) : null,
    trackCount: Number(row.track_count) || 0,
    totalDurationMs: Number(row.total_duration_ms) || 0,
    scheduleIntervalMinutes: Number(row.schedule_interval_minutes ?? 0) || 0,
    scheduleMode: row.schedule_mode === 'rotate' ? 'rotate' : 'regenerate',
    scheduleRotateCount: Number(row.schedule_rotate_count ?? 5) || 5,
    scheduleAutoSync: Boolean(row.schedule_auto_sync),
    scheduleLastRunAt: row.schedule_last_run_at ? String(row.schedule_last_run_at) : null,
    scheduleLastStatus: row.schedule_last_status ?? null,
    scheduleLastError: row.schedule_last_error ? String(row.schedule_last_error) : null,
    scheduleNextRunAt: row.schedule_next_run_at ? String(row.schedule_next_run_at) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapTrackRow(row: PlaylistTrackRow): PlaylistTrack {
  return {
    id: Number(row.id),
    playlistId: Number(row.playlist_id),
    position: Number(row.position),
    ratingKey: String(row.rating_key),
    title: String(row.title),
    artist: String(row.artist),
    album: String(row.album),
    durationMs: Number(row.duration_ms) || 0,
    thumb: row.thumb ? String(row.thumb) : null,
    matchScore:
      row.match_score !== null && row.match_score !== undefined ? Number(row.match_score) : null,
    sourceSeedRatingKey: row.source_seed_rating_key ? String(row.source_seed_rating_key) : null,
    candidateRank:
      row.candidate_rank !== null && row.candidate_rank !== undefined
        ? Number(row.candidate_rank)
        : null,
  };
}

const SUMMARY_SELECT = `
  SELECT
    p.id,
    p.name,
    p.seed_rating_key,
    p.seed_rating_keys,
    p.seed_mode,
    p.target_limit,
    p.status,
    p.stop_reason,
    p.plex_playlist_id,
    p.plex_synced_at,
    p.schedule_interval_minutes,
    p.schedule_mode,
    p.schedule_rotate_count,
    p.schedule_auto_sync,
    p.schedule_last_run_at,
    p.schedule_last_status,
    p.schedule_last_error,
    p.schedule_next_run_at,
    p.created_at,
    p.updated_at,
    COUNT(pt.id) AS track_count,
    COALESCE(SUM(pt.duration_ms), 0) AS total_duration_ms
  FROM playlists p
  LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
`;

export class PlaylistRepo {
  constructor(private readonly database: AppDatabase) {}

  createPlaylist(input: CreatePlaylistInput): PlaylistDetail {
    const now = new Date().toISOString();
    const status = input.status ?? 'draft';
    const seedRatingKeys =
      input.seedRatingKeys && input.seedRatingKeys.length > 0
        ? input.seedRatingKeys
        : input.seedRatingKey
          ? [input.seedRatingKey]
          : [];
    const primarySeed = input.seedRatingKey ?? seedRatingKeys[0] ?? null;
    const seedMode =
      input.seedMode ?? (seedRatingKeys.length > 1 ? 'blend' : primarySeed ? 'single' : null);

    const result = this.database.db
      .prepare(
        `INSERT INTO playlists (name, seed_rating_key, seed_rating_keys, seed_mode, target_limit, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.name.trim(),
        primarySeed,
        JSON.stringify(seedRatingKeys),
        seedMode,
        input.targetLimit,
        status,
        now,
        now,
      );

    const id = Number(result.lastInsertRowid);
    const created = this.getPlaylist(id);
    if (!created) {
      throw new Error('Failed to load newly created playlist');
    }
    return created;
  }

  listPlaylists(): PlaylistSummary[] {
    const rows = this.database.db
      .prepare(
        `${SUMMARY_SELECT}
         GROUP BY p.id
         ORDER BY p.updated_at DESC, p.id DESC`,
      )
      .all() as unknown as PlaylistSummaryRow[];
    return rows.map(mapSummaryRow);
  }

  getPlaylistSummary(id: number): PlaylistSummary | null {
    const row = this.database.db
      .prepare(
        `${SUMMARY_SELECT}
         WHERE p.id = ?
         GROUP BY p.id`,
      )
      .get(id) as PlaylistSummaryRow | undefined;
    return row ? mapSummaryRow(row) : null;
  }

  findByPlexPlaylistId(plexPlaylistId: string): PlaylistSummary | null {
    const row = this.database.db
      .prepare(
        `${SUMMARY_SELECT}
         WHERE p.plex_playlist_id = ?
         GROUP BY p.id
         ORDER BY p.id DESC
         LIMIT 1`,
      )
      .get(plexPlaylistId) as PlaylistSummaryRow | undefined;
    return row ? mapSummaryRow(row) : null;
  }

  createImportedPlaylist(input: {
    name: string;
    plexPlaylistId: string;
    plexSyncedAt: string;
    tracks: AppendPlaylistTrackInput[];
  }): PlaylistDetail {
    const now = new Date().toISOString();
    const id = this.database.transaction(() => {
      const result = this.database.db
        .prepare(
          `INSERT INTO playlists (
             name, seed_rating_key, target_limit, status,
             plex_playlist_id, plex_synced_at, created_at, updated_at
           ) VALUES (?, NULL, ?, 'synced', ?, ?, ?, ?)`,
        )
        .run(
          input.name.trim(),
          input.tracks.length,
          input.plexPlaylistId,
          input.plexSyncedAt,
          now,
          now,
        );

      const playlistId = Number(result.lastInsertRowid);
      const insertTrack = this.database.db.prepare(
        `INSERT INTO playlist_tracks (
           playlist_id, position, rating_key, title, artist, album,
           duration_ms, thumb, match_score, source_seed_rating_key, candidate_rank
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      input.tracks.forEach((track, idx) => {
        insertTrack.run(
          playlistId,
          idx,
          track.ratingKey,
          track.title,
          track.artist,
          track.album,
          track.durationMs,
          track.thumb,
          track.matchScore,
          track.sourceSeedRatingKey,
          track.candidateRank,
        );
      });

      return playlistId;
    });

    const created = this.getPlaylist(id);
    if (!created) {
      throw new Error('Failed to load newly imported playlist');
    }
    return created;
  }

  replacePlaylistFromPlex(
    id: number,
    input: {
      name: string;
      plexPlaylistId: string;
      plexSyncedAt: string;
      tracks: AppendPlaylistTrackInput[];
    },
  ): PlaylistDetail | null {
    const existing = this.getPlaylistSummary(id);
    if (!existing) return null;

    const now = new Date().toISOString();
    this.database.transaction(() => {
      this.database.db.prepare('DELETE FROM playlist_tracks WHERE playlist_id = ?').run(id);

      const insertTrack = this.database.db.prepare(
        `INSERT INTO playlist_tracks (
           playlist_id, position, rating_key, title, artist, album,
           duration_ms, thumb, match_score, source_seed_rating_key, candidate_rank
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      input.tracks.forEach((track, idx) => {
        insertTrack.run(
          id,
          idx,
          track.ratingKey,
          track.title,
          track.artist,
          track.album,
          track.durationMs,
          track.thumb,
          track.matchScore,
          track.sourceSeedRatingKey,
          track.candidateRank,
        );
      });

      this.database.db
        .prepare(
          `UPDATE playlists
           SET name = ?,
               target_limit = ?,
               status = 'synced',
               stop_reason = NULL,
               plex_playlist_id = ?,
               plex_synced_at = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.name.trim(),
          input.tracks.length,
          input.plexPlaylistId,
          input.plexSyncedAt,
          now,
          id,
        );
    });

    return this.getPlaylist(id);
  }

  getPlaylist(id: number): PlaylistDetail | null {
    const summary = this.getPlaylistSummary(id);
    if (!summary) return null;

    const trackRows = this.database.db
      .prepare(
        `SELECT * FROM playlist_tracks
         WHERE playlist_id = ?
         ORDER BY position ASC`,
      )
      .all(id) as unknown as PlaylistTrackRow[];

    return {
      ...summary,
      tracks: trackRows.map(mapTrackRow),
    };
  }

  appendTrack(playlistId: number, track: AppendPlaylistTrackInput, markModified = false): PlaylistTrack {
    const now = new Date().toISOString();
    return this.database.transaction(() => {
      const posRow = this.database.db
        .prepare(
          'SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM playlist_tracks WHERE playlist_id = ?',
        )
        .get(playlistId) as { next_pos: number };
      const position = Number(posRow?.next_pos) || 0;

      const insert = this.database.db
        .prepare(
          `INSERT INTO playlist_tracks (
             playlist_id, position, rating_key, title, artist, album,
             duration_ms, thumb, match_score, source_seed_rating_key, candidate_rank
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          playlistId,
          position,
          track.ratingKey,
          track.title,
          track.artist,
          track.album,
          track.durationMs,
          track.thumb,
          track.matchScore,
          track.sourceSeedRatingKey,
          track.candidateRank,
        );

      if (markModified) {
        this.database.db
          .prepare(
            `UPDATE playlists
             SET updated_at = ?,
                 status = CASE WHEN status = 'synced' THEN 'modified' ELSE status END
             WHERE id = ?`,
          )
          .run(now, playlistId);
      } else {
        this.database.db
          .prepare('UPDATE playlists SET updated_at = ? WHERE id = ?')
          .run(now, playlistId);
      }

      const row = this.database.db
        .prepare('SELECT * FROM playlist_tracks WHERE id = ?')
        .get(Number(insert.lastInsertRowid)) as unknown as PlaylistTrackRow | undefined;

      if (!row) {
        throw new Error('Failed to load newly appended playlist track');
      }
      return mapTrackRow(row);
    });
  }

  addLibraryTrack(playlistId: number, track: LibraryTrack): PlaylistTrack {
    return this.appendTrack(
      playlistId,
      {
        ratingKey: track.ratingKey,
        title: track.title,
        artist: track.artist,
        album: track.album,
        durationMs: track.durationMs,
        thumb: track.thumb,
        matchScore: null,
        sourceSeedRatingKey: null,
        candidateRank: null,
      },
      true,
    );
  }

  removeTrackById(playlistId: number, trackId: number): PlaylistDetail | null {
    const now = new Date().toISOString();
    const removed = this.database.transaction(() => {
      const res = this.database.db
        .prepare('DELETE FROM playlist_tracks WHERE playlist_id = ? AND id = ?')
        .run(playlistId, trackId);
      if (Number(res.changes) === 0) {
        return false;
      }

      const remaining = this.database.db
        .prepare('SELECT id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC')
        .all(playlistId) as unknown as Array<{ id: number }>;

      const setNeg = this.database.db.prepare(
        'UPDATE playlist_tracks SET position = ? WHERE id = ?',
      );
      remaining.forEach((row, idx) => setNeg.run(-(idx + 1), row.id));
      remaining.forEach((row, idx) => setNeg.run(idx, row.id));

      this.database.db
        .prepare(
          `UPDATE playlists
           SET updated_at = ?,
               status = CASE WHEN status = 'synced' THEN 'modified' ELSE status END
           WHERE id = ?`,
        )
        .run(now, playlistId);

      return true;
    });

    if (!removed) return null;
    return this.getPlaylist(playlistId);
  }

  replaceTrack(
    playlistId: number,
    trackId: number,
    track: AppendPlaylistTrackInput,
    markModified = true,
  ): PlaylistDetail | null {
    const now = new Date().toISOString();
    const updated = this.database.transaction(() => {
      const res = this.database.db
        .prepare(
          `UPDATE playlist_tracks
           SET rating_key = ?,
               title = ?,
               artist = ?,
               album = ?,
               duration_ms = ?,
               thumb = ?,
               match_score = ?,
               source_seed_rating_key = ?,
               candidate_rank = ?
           WHERE playlist_id = ? AND id = ?`,
        )
        .run(
          track.ratingKey,
          track.title,
          track.artist,
          track.album,
          track.durationMs,
          track.thumb,
          track.matchScore,
          track.sourceSeedRatingKey,
          track.candidateRank,
          playlistId,
          trackId,
        );

      if (Number(res.changes) === 0) {
        return false;
      }

      if (markModified) {
        this.database.db
          .prepare(
            `UPDATE playlists
             SET updated_at = ?,
                 status = CASE WHEN status = 'synced' THEN 'modified' ELSE status END
             WHERE id = ?`,
          )
          .run(now, playlistId);
      } else {
        this.database.db
          .prepare('UPDATE playlists SET updated_at = ? WHERE id = ?')
          .run(now, playlistId);
      }

      return true;
    });

    if (!updated) return null;
    return this.getPlaylist(playlistId);
  }

  reorderTracks(playlistId: number, orderedTrackIds: number[]): PlaylistDetail | null {
    const existing = this.getPlaylist(playlistId);
    if (!existing) return null;

    if (orderedTrackIds.length !== existing.tracks.length) {
      throw new Error('Ordered track IDs length must match playlist track count');
    }

    const existingIdSet = new Set(existing.tracks.map((t) => t.id));
    const uniqueNewIds = new Set(orderedTrackIds);
    if (uniqueNewIds.size !== existingIdSet.size) {
      throw new Error('Ordered track IDs must contain unique playlist track IDs');
    }
    for (const id of orderedTrackIds) {
      if (!existingIdSet.has(id)) {
        throw new Error(`Track ID ${id} does not belong to playlist ${playlistId}`);
      }
    }

    const now = new Date().toISOString();
    this.database.transaction(() => {
      const updatePos = this.database.db.prepare(
        'UPDATE playlist_tracks SET position = ? WHERE id = ? AND playlist_id = ?',
      );
      orderedTrackIds.forEach((id, idx) => updatePos.run(-(idx + 1), id, playlistId));
      orderedTrackIds.forEach((id, idx) => updatePos.run(idx, id, playlistId));

      this.database.db
        .prepare(
          `UPDATE playlists
           SET updated_at = ?,
               status = CASE WHEN status = 'synced' THEN 'modified' ELSE status END
           WHERE id = ?`,
        )
        .run(now, playlistId);
    });

    return this.getPlaylist(playlistId);
  }

  updatePlaylist(
    id: number,
    patch: {
      name?: string;
      targetLimit?: number;
      status?: PlaylistStatus;
      stopReason?: ChainStopReason | null;
      plexPlaylistId?: string | null;
      plexSyncedAt?: string | null;
    },
  ): PlaylistSummary | null {
    const existing = this.getPlaylistSummary(id);
    if (!existing) return null;

    const now = new Date().toISOString();
    const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
    const nextTargetLimit =
      patch.targetLimit !== undefined ? patch.targetLimit : existing.targetLimit;
    let nextStatus = patch.status ?? existing.status;
    if (patch.name !== undefined && patch.name.trim() !== existing.name && patch.status === undefined) {
      if (existing.status === 'synced') {
        nextStatus = 'modified';
      }
    }

    const nextStopReason =
      patch.stopReason !== undefined ? patch.stopReason : existing.stopReason;
    const nextPlexPlaylistId =
      patch.plexPlaylistId !== undefined ? patch.plexPlaylistId : existing.plexPlaylistId;
    const nextPlexSyncedAt =
      patch.plexSyncedAt !== undefined ? patch.plexSyncedAt : existing.plexSyncedAt;

    this.database.db
      .prepare(
        `UPDATE playlists
         SET name = ?,
             target_limit = ?,
             status = ?,
             stop_reason = ?,
             plex_playlist_id = ?,
             plex_synced_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextName,
        nextTargetLimit,
        nextStatus,
        nextStopReason,
        nextPlexPlaylistId,
        nextPlexSyncedAt,
        now,
        id,
      );

    return this.getPlaylistSummary(id);
  }

  deletePlaylist(id: number): boolean {
    const res = this.database.db.prepare('DELETE FROM playlists WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  clearMissingTracks(playlistId: number): void {
    this.database.db
      .prepare('DELETE FROM playlist_missing_tracks WHERE playlist_id = ?')
      .run(playlistId);
  }

  recordMissingTracks(
    playlistId: number,
    items: Array<{
      canonicalKey: string;
      recordingMbid: string | null;
      artist: string;
      title: string;
      score: number | null;
    }>,
  ): void {
    if (items.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.database.db.prepare(
      `INSERT INTO playlist_missing_tracks (
         playlist_id, canonical_key, recording_mbid, artist, title, hit_count, best_score, last_seen_at
       ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(playlist_id, canonical_key) DO UPDATE SET
         hit_count = playlist_missing_tracks.hit_count + 1,
         recording_mbid = COALESCE(playlist_missing_tracks.recording_mbid, excluded.recording_mbid),
         best_score = CASE
           WHEN excluded.best_score IS NULL THEN playlist_missing_tracks.best_score
           WHEN playlist_missing_tracks.best_score IS NULL THEN excluded.best_score
           WHEN excluded.best_score > playlist_missing_tracks.best_score THEN excluded.best_score
           ELSE playlist_missing_tracks.best_score
         END,
         last_seen_at = excluded.last_seen_at`,
    );

    this.database.transaction(() => {
      for (const item of items) {
        stmt.run(
          playlistId,
          item.canonicalKey,
          item.recordingMbid,
          item.artist,
          item.title,
          item.score,
          now,
        );
      }
    });
  }

  getMissingTracks(playlistId: number, limit = 100): MissingTrackRecord[] {
    const rows = this.database.db
      .prepare(
        `SELECT id, playlist_id, canonical_key, recording_mbid, artist, title, hit_count, best_score, last_seen_at
         FROM playlist_missing_tracks
         WHERE playlist_id = ?
         ORDER BY hit_count DESC, best_score DESC, artist ASC, title ASC
         LIMIT ?`,
      )
      .all(playlistId, limit) as Array<{
      id: number;
      playlist_id: number;
      canonical_key: string;
      recording_mbid: string | null;
      artist: string;
      title: string;
      hit_count: number;
      best_score: number | null;
      last_seen_at: string;
    }>;

    return rows.map((r) => ({
      id: Number(r.id),
      playlistId: Number(r.playlist_id),
      canonicalKey: String(r.canonical_key),
      recordingMbid: r.recording_mbid ? String(r.recording_mbid) : null,
      artist: String(r.artist),
      title: String(r.title),
      hitCount: Number(r.hit_count),
      bestScore: r.best_score !== null && r.best_score !== undefined ? Number(r.best_score) : null,
      lastSeenAt: String(r.last_seen_at),
    }));
  }

  updatePlaylistSchedule(
    id: number,
    patch: UpdatePlaylistScheduleRequest,
  ): PlaylistSummary | null {
    const existing = this.getPlaylistSummary(id);
    if (!existing) return null;

    const intervalMinutes = Math.max(0, Math.min(43200, Math.floor(patch.scheduleIntervalMinutes)));
    const mode: PlaylistScheduleMode =
      patch.scheduleMode === 'rotate' || (patch.scheduleMode === undefined && existing.scheduleMode === 'rotate')
        ? 'rotate'
        : 'regenerate';
    const rotateCount =
      patch.scheduleRotateCount !== undefined
        ? Math.max(1, Math.min(100, Math.floor(patch.scheduleRotateCount)))
        : existing.scheduleRotateCount;
    const autoSync =
      patch.scheduleAutoSync !== undefined ? patch.scheduleAutoSync : existing.scheduleAutoSync;

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const nextRunAt =
      intervalMinutes > 0 ? new Date(nowMs + intervalMinutes * 60_000).toISOString() : null;

    this.database.db
      .prepare(
        `UPDATE playlists
         SET schedule_interval_minutes = ?,
             schedule_mode = ?,
             schedule_rotate_count = ?,
             schedule_auto_sync = ?,
             schedule_next_run_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(intervalMinutes, mode, rotateCount, autoSync ? 1 : 0, nextRunAt, now, id);

    return this.getPlaylistSummary(id);
  }

  recordScheduleRun(
    id: number,
    result: {
      status: PlaylistScheduleStatus;
      error: string | null;
      nextRunAt: string | null;
      ranAt?: string;
    },
  ): PlaylistSummary | null {
    const ranAt = result.ranAt ?? new Date().toISOString();
    this.database.db
      .prepare(
        `UPDATE playlists
         SET schedule_last_run_at = ?,
             schedule_last_status = ?,
             schedule_last_error = ?,
             schedule_next_run_at = ?
         WHERE id = ?`,
      )
      .run(ranAt, result.status, result.error, result.nextRunAt, id);
    return this.getPlaylistSummary(id);
  }

  listDueScheduledPlaylists(nowIso = new Date().toISOString()): PlaylistSummary[] {
    const rows = this.database.db
      .prepare(
        `${SUMMARY_SELECT}
         WHERE p.schedule_interval_minutes > 0
           AND (p.schedule_next_run_at IS NULL OR p.schedule_next_run_at <= ?)
         GROUP BY p.id
         ORDER BY p.schedule_next_run_at ASC, p.id ASC`,
      )
      .all(nowIso) as unknown as PlaylistSummaryRow[];
    return rows.map(mapSummaryRow);
  }

  resetPlaylistForRegeneration(id: number): PlaylistSummary | null {
    const existing = this.getPlaylistSummary(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.database.transaction(() => {
      this.database.db.prepare('DELETE FROM playlist_tracks WHERE playlist_id = ?').run(id);
      this.database.db.prepare('DELETE FROM playlist_missing_tracks WHERE playlist_id = ?').run(id);
      this.database.db
        .prepare(
          `UPDATE playlists
           SET status = 'building',
               stop_reason = NULL,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(now, id);
    });
    return this.getPlaylistSummary(id);
  }

  trimOldestTracks(id: number, count: number): PlaylistDetail | null {
    const existing = this.getPlaylist(id);
    if (!existing) return null;
    if (count <= 0 || existing.tracks.length <= 1) return existing;

    const removeCount = Math.min(count, existing.tracks.length - 1);
    const remaining = existing.tracks.slice(removeCount);
    const now = new Date().toISOString();

    this.database.transaction(() => {
      this.database.db.prepare('DELETE FROM playlist_tracks WHERE playlist_id = ?').run(id);
      const insert = this.database.db.prepare(
        `INSERT INTO playlist_tracks (
           playlist_id, position, rating_key, title, artist, album,
           duration_ms, thumb, match_score, source_seed_rating_key, candidate_rank
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      remaining.forEach((track, idx) => {
        insert.run(
          id,
          idx,
          track.ratingKey,
          track.title,
          track.artist,
          track.album,
          track.durationMs,
          track.thumb,
          track.matchScore,
          track.sourceSeedRatingKey,
          track.candidateRank,
        );
      });
      const nextStatus: PlaylistStatus =
        existing.status === 'synced' ? 'modified' : existing.status;
      this.database.db
        .prepare('UPDATE playlists SET status = ?, updated_at = ? WHERE id = ?')
        .run(nextStatus, now, id);
    });

    return this.getPlaylist(id);
  }
}
