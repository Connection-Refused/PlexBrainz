import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tracks (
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
  artist_mbid TEXT,
  genres TEXT NOT NULL DEFAULT '[]',
  styles TEXT NOT NULL DEFAULT '[]',
  moods TEXT NOT NULL DEFAULT '[]',
  norm_artist TEXT NOT NULL,
  norm_album_artist TEXT NOT NULL,
  norm_title TEXT NOT NULL,
  loose_artist TEXT NOT NULL,
  loose_album_artist TEXT NOT NULL,
  loose_title TEXT NOT NULL,
  synced_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tracks_norm
  ON tracks(norm_artist, norm_title);

CREATE INDEX IF NOT EXISTS idx_tracks_loose
  ON tracks(loose_artist, loose_title);

CREATE INDEX IF NOT EXISTS idx_tracks_album_norm
  ON tracks(norm_album_artist, norm_title);

CREATE INDEX IF NOT EXISTS idx_tracks_album_loose
  ON tracks(loose_album_artist, loose_title);

CREATE INDEX IF NOT EXISTS idx_tracks_section
  ON tracks(section_id);

CREATE VIRTUAL TABLE IF NOT EXISTS tracks_fts USING fts5(
  title,
  artist,
  album,
  content='tracks',
  content_rowid='rowid'
);

CREATE TRIGGER IF NOT EXISTS tracks_ai AFTER INSERT ON tracks BEGIN
  INSERT INTO tracks_fts(rowid, title, artist, album)
  VALUES (new.rowid, new.title, new.artist, new.album);
END;

CREATE TRIGGER IF NOT EXISTS tracks_ad AFTER DELETE ON tracks BEGIN
  INSERT INTO tracks_fts(tracks_fts, rowid, title, artist, album)
  VALUES ('delete', old.rowid, old.title, old.artist, old.album);
END;

CREATE TRIGGER IF NOT EXISTS tracks_au AFTER UPDATE ON tracks BEGIN
  INSERT INTO tracks_fts(tracks_fts, rowid, title, artist, album)
  VALUES ('delete', old.rowid, old.title, old.artist, old.album);
  INSERT INTO tracks_fts(rowid, title, artist, album)
  VALUES (new.rowid, new.title, new.artist, new.album);
END;

CREATE TABLE IF NOT EXISTS sync_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  tracks_synced INTEGER NOT NULL DEFAULT 0,
  tracks_removed INTEGER NOT NULL DEFAULT 0,
  sections_synced TEXT NOT NULL DEFAULT '[]',
  error_message TEXT
);

CREATE TABLE IF NOT EXISTS playlists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  seed_rating_key TEXT,
  seed_rating_keys TEXT NOT NULL DEFAULT '[]',
  seed_mode TEXT,
  target_limit INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  stop_reason TEXT,
  plex_playlist_id TEXT,
  plex_synced_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS playlist_tracks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  rating_key TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  album TEXT NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  thumb TEXT,
  match_score REAL,
  source_seed_rating_key TEXT,
  candidate_rank INTEGER,
  UNIQUE(playlist_id, position)
);

CREATE INDEX IF NOT EXISTS idx_playlist_tracks_playlist
  ON playlist_tracks(playlist_id, position);

CREATE TABLE IF NOT EXISTS playlist_missing_tracks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  canonical_key TEXT NOT NULL,
  recording_mbid TEXT,
  artist TEXT NOT NULL,
  title TEXT NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 1,
  best_score REAL,
  last_seen_at TEXT NOT NULL,
  UNIQUE(playlist_id, canonical_key)
);

CREATE INDEX IF NOT EXISTS idx_playlist_missing_tracks_playlist
  ON playlist_missing_tracks(playlist_id, hit_count DESC);
`;

export class AppDatabase {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;
  private inTransaction = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec(SCHEMA_SQL);
    this.ensureMigrations();
  }

  private ensureMigrations(): void {
    const columns = this.db.prepare('PRAGMA table_info(tracks)').all() as Array<{ name: string }>;
    const existing = new Set(columns.map((col) => col.name));
    if (!existing.has('mbid')) {
      this.db.exec('ALTER TABLE tracks ADD COLUMN mbid TEXT;');
    }
    if (!existing.has('artist_mbid')) {
      this.db.exec('ALTER TABLE tracks ADD COLUMN artist_mbid TEXT;');
    }
    if (!existing.has('genres')) {
      this.db.exec("ALTER TABLE tracks ADD COLUMN genres TEXT NOT NULL DEFAULT '[]';");
    }
    if (!existing.has('styles')) {
      this.db.exec("ALTER TABLE tracks ADD COLUMN styles TEXT NOT NULL DEFAULT '[]';");
    }
    if (!existing.has('moods')) {
      this.db.exec("ALTER TABLE tracks ADD COLUMN moods TEXT NOT NULL DEFAULT '[]';");
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_tracks_mbid ON tracks(mbid);');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_tracks_artist_mbid ON tracks(artist_mbid);');

    const playlistCols = this.db.prepare('PRAGMA table_info(playlists)').all() as Array<{ name: string }>;
    const existingPlaylistCols = new Set(playlistCols.map((col) => col.name));
    if (!existingPlaylistCols.has('seed_rating_keys')) {
      this.db.exec("ALTER TABLE playlists ADD COLUMN seed_rating_keys TEXT NOT NULL DEFAULT '[]';");
    }
    if (!existingPlaylistCols.has('seed_mode')) {
      this.db.exec('ALTER TABLE playlists ADD COLUMN seed_mode TEXT;');
    }
    if (!existingPlaylistCols.has('schedule_interval_minutes')) {
      this.db.exec(
        'ALTER TABLE playlists ADD COLUMN schedule_interval_minutes INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!existingPlaylistCols.has('schedule_mode')) {
      this.db.exec(
        "ALTER TABLE playlists ADD COLUMN schedule_mode TEXT NOT NULL DEFAULT 'regenerate';",
      );
    }
    if (!existingPlaylistCols.has('schedule_rotate_count')) {
      this.db.exec(
        'ALTER TABLE playlists ADD COLUMN schedule_rotate_count INTEGER NOT NULL DEFAULT 5;',
      );
    }
    if (!existingPlaylistCols.has('schedule_auto_sync')) {
      this.db.exec(
        'ALTER TABLE playlists ADD COLUMN schedule_auto_sync INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!existingPlaylistCols.has('schedule_last_run_at')) {
      this.db.exec('ALTER TABLE playlists ADD COLUMN schedule_last_run_at TEXT;');
    }
    if (!existingPlaylistCols.has('schedule_last_status')) {
      this.db.exec('ALTER TABLE playlists ADD COLUMN schedule_last_status TEXT;');
    }
    if (!existingPlaylistCols.has('schedule_last_error')) {
      this.db.exec('ALTER TABLE playlists ADD COLUMN schedule_last_error TEXT;');
    }
    if (!existingPlaylistCols.has('schedule_next_run_at')) {
      this.db.exec('ALTER TABLE playlists ADD COLUMN schedule_next_run_at TEXT;');
    }
  }

  transaction<T>(fn: () => T): T {
    if (this.inTransaction) {
      return fn();
    }
    this.inTransaction = true;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure if connection already rolled back
      }
      throw err;
    } finally {
      this.inTransaction = false;
    }
  }

  close(): void {
    this.db.close();
  }
}
