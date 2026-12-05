import { useEffect, useState, type FormEvent } from 'react';
import type { LibraryTrack, PlaylistDetail } from '../../../shared/types';
import { formatDuration, searchLibraryTracks } from '../api';
import {
  AlertIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CheckCircleIcon,
  DownloadCloudIcon,
  PlusIcon,
  SparkChainIcon,
  TrashIcon,
  UploadCloudIcon,
} from './Icons';
import { TrackArt } from './TrackArt';

interface PlaylistEditorProps {
  playlist: PlaylistDetail;
  syncingToPlex: boolean;
  pullingFromPlex: boolean;
  onRename: (name: string) => Promise<void>;
  onMoveTrack: (index: number, direction: -1 | 1) => Promise<void>;
  onRemoveTrack: (trackId: number) => Promise<void>;
  onAddTrack: (ratingKey: string) => Promise<void>;
  onSyncToPlex: () => Promise<void>;
  onPullFromPlex: () => Promise<void>;
  onNewChain: () => void;
}

function describeStopReason(reason: PlaylistDetail['stopReason']): string | null {
  switch (reason) {
    case 'limit_reached':
      return 'Target track limit reached';
    case 'dead_end':
      return 'Stopped early: no further ListenBrainz matches in local Plex library';
    case 'cancelled':
      return 'Stopped by user (partial draft saved locally)';
    case 'error':
      return 'Stopped due to API error (partial draft saved locally)';
    default:
      return null;
  }
}

export function PlaylistEditor({
  playlist,
  syncingToPlex,
  pullingFromPlex,
  onRename,
  onMoveTrack,
  onRemoveTrack,
  onAddTrack,
  onSyncToPlex,
  onPullFromPlex,
  onNewChain,
}: PlaylistEditorProps) {
  const [nameInput, setNameInput] = useState(playlist.name);
  const [nameError, setNameError] = useState<string | null>(null);
  const [savingName, setSavingName] = useState(false);

  const [showAddPanel, setShowAddPanel] = useState(false);
  const [addQuery, setAddQuery] = useState('');
  const [addResults, setAddResults] = useState<LibraryTrack[]>([]);
  const [addLoading, setAddLoading] = useState(false);

  useEffect(() => {
    setNameInput(playlist.name);
    setNameError(null);
  }, [playlist.id, playlist.name]);

  useEffect(() => {
    if (!showAddPanel) return;
    const timer = setTimeout(async () => {
      setAddLoading(true);
      try {
        const res = await searchLibraryTracks(addQuery, 15, 0);
        setAddResults(res.tracks);
      } finally {
        setAddLoading(false);
      }
    }, 180);
    return () => clearTimeout(timer);
  }, [showAddPanel, addQuery]);

  const handleRenameSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = nameInput.trim();
    if (!trimmed) {
      setNameError('Playlist name cannot be empty.');
      return;
    }
    if (trimmed === playlist.name) return;
    setSavingName(true);
    setNameError(null);
    try {
      await onRename(trimmed);
    } catch (err) {
      setNameError(err instanceof Error ? err.message : 'Rename failed');
    } finally {
      setSavingName(false);
    }
  };

  const stopNote = describeStopReason(playlist.stopReason);
  const existingKeys = new Set(playlist.tracks.map((t) => t.ratingKey));

  return (
    <section className="panel">
      <div className="playlist-header">
        <div style={{ flex: '1 1 340px' }}>
          <form
            className="playlist-title-edit"
            onSubmit={handleRenameSubmit}
            aria-label="Rename playlist"
            noValidate
          >
            <label htmlFor="active-playlist-name" className="visually-hidden">
              Playlist name
            </label>
            <input
              id="active-playlist-name"
              name="playlistName"
              type="text"
              required
              maxLength={200}
              value={nameInput}
              aria-invalid={nameError ? 'true' : undefined}
              aria-describedby={nameError ? 'rename-error' : undefined}
              onChange={(e) => {
                setNameInput(e.target.value);
                if (nameError) setNameError(null);
              }}
            />
            {nameInput.trim() !== playlist.name && (
              <button type="submit" className="btn btn-sm" disabled={savingName}>
                {savingName ? 'Saving…' : 'Save Name'}
              </button>
            )}
          </form>
          {nameError && (
            <p id="rename-error" className="field-error" role="alert">
              <AlertIcon size={15} />
              <span>{nameError}</span>
            </p>
          )}

          <div className="playlist-stats">
            {playlist.status === 'synced' ? (
              <span className="badge badge-synced">
                <CheckCircleIcon size={13} />
                <span>Synced to Plex</span>
              </span>
            ) : playlist.status === 'modified' ? (
              <span className="badge badge-modified">
                <SparkChainIcon size={13} />
                <span>Unsynced Changes</span>
              </span>
            ) : (
              <span className="badge">Local Draft (SQLite)</span>
            )}
            <span>
              {playlist.tracks.length} {playlist.tracks.length === 1 ? 'track' : 'tracks'}
            </span>
            <span aria-hidden="true">·</span>
            <span>{formatDuration(playlist.totalDurationMs)} total</span>
            {playlist.plexSyncedAt && (
              <>
                <span aria-hidden="true">·</span>
                <span>
                  Last synced {new Date(playlist.plexSyncedAt).toLocaleString()}
                </span>
              </>
            )}
          </div>

          {stopNote && (
            <p className="field-hint" style={{ marginTop: '0.4rem' }}>
              {stopNote}
            </p>
          )}
        </div>

        <div className="playlist-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={syncingToPlex || pullingFromPlex || playlist.tracks.length === 0}
            onClick={() => void onSyncToPlex()}
          >
            <UploadCloudIcon size={16} />
            <span>
              {syncingToPlex
                ? 'Syncing to Plex…'
                : playlist.plexPlaylistId
                  ? 'Update Playlist in Plex'
                  : 'Sync to Plex'}
            </span>
          </button>

          {playlist.plexPlaylistId && (
            <button
              type="button"
              className="btn"
              disabled={syncingToPlex || pullingFromPlex}
              onClick={() => void onPullFromPlex()}
              title="Pull latest tracks and title from Plex"
            >
              <DownloadCloudIcon size={16} />
              <span>{pullingFromPlex ? 'Refreshing…' : 'Refresh from Plex'}</span>
            </button>
          )}

          <button
            type="button"
            className="btn"
            aria-expanded={showAddPanel}
            aria-controls="add-track-drawer"
            onClick={() => setShowAddPanel((prev) => !prev)}
          >
            <PlusIcon size={16} />
            <span>Add Track</span>
          </button>

          <button type="button" className="btn btn-ghost" onClick={onNewChain}>
            <SparkChainIcon size={16} />
            <span>New Chain</span>
          </button>
        </div>
      </div>

      {showAddPanel && (
        <div
          id="add-track-drawer"
          className="panel"
          style={{ marginBottom: '1rem', backgroundColor: 'var(--bg-canvas)' }}
        >
          <search>
            <form
              className="search-form"
              onSubmit={(e) => e.preventDefault()}
              aria-label="Search library tracks to add"
            >
              <div className="form-group">
                <label htmlFor="add-track-query">Add a track from your local Plex library</label>
                <input
                  id="add-track-query"
                  name="addTrackQuery"
                  type="search"
                  value={addQuery}
                  onChange={(e) => setAddQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && e.nativeEvent.isComposing) {
                      e.preventDefault();
                    }
                  }}
                  placeholder="Search by title, artist, or album"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setShowAddPanel(false)}
              >
                Done
              </button>
            </form>
          </search>

          {addLoading ? (
            <p className="field-hint">Searching…</p>
          ) : (
            <ul className="track-results scroller" style={{ maxBlockSize: '240px' }} role="list">
              {addResults.map((track) => {
                const alreadyAdded = existingKeys.has(track.ratingKey);
                return (
                  <li key={track.ratingKey} className="track-result-item">
                    <TrackArt ratingKey={track.ratingKey} thumb={track.thumb} />
                    <div className="track-info">
                      <div className="track-title">{track.title}</div>
                      <div className="track-meta">
                        {track.artist}
                        {track.album ? ` · ${track.album}` : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={alreadyAdded}
                      onClick={() => void onAddTrack(track.ratingKey)}
                    >
                      {alreadyAdded ? (
                        <span>In Playlist</span>
                      ) : (
                        <span>
                          Add{' '}
                          <span className="visually-hidden">
                            {track.title} by {track.artist}
                          </span>
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {playlist.tracks.length === 0 ? (
        <p className="field-hint">This playlist has no tracks. Use "Add Track" or start a new chain.</p>
      ) : (
        <div className="table-wrap">
          <table className="track-table">
            <caption>
              Ordered playlist tracks for {playlist.name} ({playlist.tracks.length} tracks)
            </caption>
            <thead>
              <tr>
                <th scope="col">#</th>
                <th scope="col">Track</th>
                <th scope="col">Artist</th>
                <th scope="col">Album</th>
                <th scope="col">Match</th>
                <th scope="col">Duration</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {playlist.tracks.map((track, idx) => {
                const isSeed =
                  playlist.seedRatingKey !== null &&
                  idx === 0 &&
                  track.sourceSeedRatingKey === null &&
                  track.matchScore === null;
                return (
                  <tr key={track.id}>
                    <td data-label="#" className="num-col">
                      {idx + 1}
                    </td>
                    <td data-label="Track">
                      <div className="track-cell-main">
                        <TrackArt ratingKey={track.ratingKey} thumb={track.thumb} />
                        <strong>{track.title}</strong>
                      </div>
                    </td>
                    <td data-label="Artist">{track.artist}</td>
                    <td data-label="Album" style={{ color: 'var(--text-secondary)' }}>
                      {track.album || '—'}
                    </td>
                    <td data-label="Match">
                      {isSeed ? (
                        <span className="badge badge-seed">Seed</span>
                      ) : track.matchScore !== null ? (
                        <span className="badge">
                          {Math.round(track.matchScore * 100)}%
                          {track.candidateRank ? ` · #${track.candidateRank}` : ''}
                        </span>
                      ) : (
                        <span className="badge">Manual</span>
                      )}
                    </td>
                    <td data-label="Duration" className="num-col">
                      {formatDuration(track.durationMs)}
                    </td>
                    <td data-label="Actions">
                      <div className="row-actions">
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          disabled={idx === 0}
                          aria-label={`Move ${track.title} up`}
                          onClick={() => void onMoveTrack(idx, -1)}
                        >
                          <ArrowUpIcon size={15} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          disabled={idx === playlist.tracks.length - 1}
                          aria-label={`Move ${track.title} down`}
                          onClick={() => void onMoveTrack(idx, 1)}
                        >
                          <ArrowDownIcon size={15} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          aria-label={`Remove ${track.title} from playlist`}
                          onClick={() => void onRemoveTrack(track.id)}
                        >
                          <TrashIcon size={15} />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
