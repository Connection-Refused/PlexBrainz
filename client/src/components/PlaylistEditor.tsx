import { useEffect, useRef, useState, type FormEvent } from 'react';
import type {
  ContinueChainRequest,
  LibraryFilterOptions,
  LibraryTrack,
  PlaylistDetail,
  PlaylistScheduleMode,
  PublicSettings,
  UpdatePlaylistScheduleRequest,
} from '../../../shared/types';
import { fetchPlaylistContextTags, formatDuration, searchLibraryTracks } from '../api';
import {
  ChainControlsPanel,
  createInitialChainControls,
  toChainControlOptions,
  type ChainControlsValue,
} from './ChainControlsPanel';
import {
  AlertIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CheckCircleIcon,
  DownloadCloudIcon,
  PlusIcon,
  SparkChainIcon,
  SwapIcon,
  TrashIcon,
  UploadCloudIcon,
} from './Icons';
import { TrackArt } from './TrackArt';
import { MissingTracksDialog } from './MissingTracksDialog';

interface PlaylistEditorProps {
  playlist: PlaylistDetail;
  building: boolean;
  syncingToPlex: boolean;
  pullingFromPlex: boolean;
  filterOptions: LibraryFilterOptions | null;
  defaultControls: PublicSettings | null;
  onRename: (name: string) => Promise<void>;
  onMoveTrack: (index: number, direction: -1 | 1) => Promise<void>;
  onSwapTrack: (trackId: number) => Promise<void>;
  onRemoveTrack: (trackId: number) => Promise<void>;
  onAddTrack: (ratingKey: string) => Promise<void>;
  onContinueChain: (params: ContinueChainRequest) => void;
  onSyncToPlex: () => Promise<void>;
  onPullFromPlex: () => Promise<void>;
  onUpdateSchedule: (payload: UpdatePlaylistScheduleRequest) => Promise<void>;
  onRunScheduleNow: () => Promise<void>;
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
  building,
  syncingToPlex,
  pullingFromPlex,
  filterOptions,
  defaultControls,
  onRename,
  onMoveTrack,
  onSwapTrack,
  onRemoveTrack,
  onAddTrack,
  onContinueChain,
  onSyncToPlex,
  onPullFromPlex,
  onUpdateSchedule,
  onRunScheduleNow,
  onNewChain,
}: PlaylistEditorProps) {
  const [nameInput, setNameInput] = useState(playlist.name);
  const [showMissingDialog, setShowMissingDialog] = useState(false);
  const [showSchedulePanel, setShowSchedulePanel] = useState(false);
  const [scheduleInterval, setScheduleInterval] = useState(playlist.scheduleIntervalMinutes);
  const [scheduleMode, setScheduleMode] = useState<PlaylistScheduleMode>(playlist.scheduleMode);
  const [scheduleRotateCount, setScheduleRotateCount] = useState(playlist.scheduleRotateCount);
  const [scheduleAutoSync, setScheduleAutoSync] = useState(playlist.scheduleAutoSync);
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [runningSchedule, setRunningSchedule] = useState(false);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [savingName, setSavingName] = useState(false);
  const [swappingTrackId, setSwappingTrackId] = useState<number | null>(null);

  const [showAddPanel, setShowAddPanel] = useState(false);
  const [addQuery, setAddQuery] = useState('');
  const [addResults, setAddResults] = useState<LibraryTrack[]>([]);
  const [addLoading, setAddLoading] = useState(false);

  const maxAdditional = Math.max(0, 200 - playlist.tracks.length);
  const [showContinuePanel, setShowContinuePanel] = useState(false);
  const [additionalInput, setAdditionalInput] = useState('10');
  const [additionalError, setAdditionalError] = useState<string | null>(null);
  const [continueSeedKey, setContinueSeedKey] = useState('');
  const [fallbackToEarlier, setFallbackToEarlier] = useState(true);
  const [playlistContextTags, setPlaylistContextTags] = useState<{
    genres: string[];
    styles: string[];
    moods: string[];
  }>({ genres: [], styles: [], moods: [] });
  const [continueControls, setContinueControls] = useState<ChainControlsValue>(() =>
    createInitialChainControls({
      artistCooldown: defaultControls?.defaultArtistCooldown,
      discoveryBias: defaultControls?.defaultDiscoveryBias,
      similarLimit: defaultControls?.defaultSimilarLimit,
    }),
  );
  const additionalInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!defaultControls) return;
    setContinueControls((prev) => ({
      ...prev,
      artistCooldown: defaultControls.defaultArtistCooldown,
      discoveryBias: defaultControls.defaultDiscoveryBias,
      similarLimit: defaultControls.defaultSimilarLimit,
    }));
  }, [
    defaultControls?.defaultArtistCooldown,
    defaultControls?.defaultDiscoveryBias,
    defaultControls?.defaultSimilarLimit,
  ]);

  useEffect(() => {
    setNameInput(playlist.name);
    setNameError(null);
    setShowContinuePanel(false);
    setShowSchedulePanel(false);
    setAdditionalError(null);
    setScheduleInterval(playlist.scheduleIntervalMinutes);
    setScheduleMode(playlist.scheduleMode);
    setScheduleRotateCount(playlist.scheduleRotateCount);
    setScheduleAutoSync(playlist.scheduleAutoSync);
    setScheduleError(null);
    const lastTrack = playlist.tracks[playlist.tracks.length - 1];
    setContinueSeedKey(lastTrack ? lastTrack.ratingKey : '');
    const defaultAdd = Math.min(10, Math.max(1, 200 - playlist.tracks.length));
    setAdditionalInput(String(defaultAdd));
  }, [playlist.id, playlist.name, playlist.tracks.length]);

  useEffect(() => {
    let cancelled = false;
    void fetchPlaylistContextTags(playlist.id)
      .then((tags) => {
        if (!cancelled) setPlaylistContextTags(tags);
      })
      .catch(() => {
        if (!cancelled) setPlaylistContextTags({ genres: [], styles: [], moods: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [playlist.id, playlist.tracks.length]);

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

  const handleSwapClick = async (trackId: number) => {
    setSwappingTrackId(trackId);
    try {
      await onSwapTrack(trackId);
    } finally {
      setSwappingTrackId((current) => (current === trackId ? null : current));
    }
  };

  const handleContinueSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = additionalInput.trim();
    const parsed = Number(trimmed);
    if (!trimmed || !Number.isInteger(parsed) || parsed < 1 || parsed > maxAdditional) {
      setAdditionalError(
        maxAdditional > 0
          ? `Enter a whole number between 1 and ${maxAdditional}.`
          : 'This playlist has reached the maximum of 200 tracks.',
      );
      additionalInputRef.current?.focus();
      return;
    }

    setAdditionalError(null);
    setShowContinuePanel(false);
    onContinueChain({
      additionalTracks: parsed,
      seedRatingKey: continueSeedKey || undefined,
      fallbackToEarlierTracks: fallbackToEarlier,
      ...toChainControlOptions(continueControls),
    });
  };

  const stopNote = describeStopReason(playlist.stopReason);
  const existingKeys = new Set(playlist.tracks.map((t) => t.ratingKey));
  const continuePresets = [5, 10, 20, 30].filter((n) => n <= maxAdditional);
  const parsedAdditional = Number(additionalInput.trim());
  const previewTotal =
    Number.isInteger(parsedAdditional) && parsedAdditional >= 1
      ? Math.min(200, playlist.tracks.length + parsedAdditional)
      : playlist.tracks.length;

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

          {playlist.scheduleIntervalMinutes > 0 && (
            <p className="field-hint" style={{ marginTop: '0.35rem' }}>
              Auto-refresh: every{' '}
              {playlist.scheduleIntervalMinutes >= 1440
                ? `${Math.round(playlist.scheduleIntervalMinutes / 1440)}d`
                : `${Math.round(playlist.scheduleIntervalMinutes / 60)}h`}{' '}
              ({playlist.scheduleMode === 'rotate' ? `rotate ${playlist.scheduleRotateCount}` : 'regenerate'})
              {playlist.scheduleAutoSync ? ' · auto-sync' : ''}
              {playlist.scheduleNextRunAt
                ? ` · Next: ${new Date(playlist.scheduleNextRunAt).toLocaleString()}`
                : ''}
              {playlist.scheduleLastRunAt
                ? ` · Last: ${playlist.scheduleLastStatus ?? 'ran'} (${new Date(playlist.scheduleLastRunAt).toLocaleString()})`
                : ''}
              {playlist.scheduleLastStatus === 'error' && playlist.scheduleLastError
                ? ` — ${playlist.scheduleLastError}`
                : ''}
            </p>
          )}
        </div>

        <div className="playlist-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={building || syncingToPlex || pullingFromPlex || playlist.tracks.length === 0}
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
              disabled={building || syncingToPlex || pullingFromPlex}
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
            aria-expanded={showContinuePanel}
            aria-controls="continue-chain-drawer"
            disabled={
              building ||
              syncingToPlex ||
              pullingFromPlex ||
              playlist.tracks.length === 0 ||
              maxAdditional === 0
            }
            onClick={() => {
              setShowContinuePanel((prev) => !prev);
              setShowAddPanel(false);
            }}
          >
            <SparkChainIcon size={16} />
            <span>Continue Chain</span>
          </button>

          <button
            type="button"
            className="btn"
            aria-expanded={showAddPanel}
            aria-controls="add-track-drawer"
            disabled={building}
            onClick={() => {
              setShowAddPanel((prev) => !prev);
              setShowContinuePanel(false);
            }}
          >
            <PlusIcon size={16} />
            <span>Add Track</span>
          </button>

          <button
            type="button"
            className="btn"
            aria-expanded={showSchedulePanel}
            aria-controls="schedule-playlist-drawer"
            disabled={building || runningSchedule}
            onClick={() => {
              setShowSchedulePanel((prev) => !prev);
              setShowContinuePanel(false);
              setShowAddPanel(false);
            }}
          >
            <span>
              {playlist.scheduleIntervalMinutes > 0 ? 'Schedule (Active)' : 'Schedule'}
            </span>
          </button>

          <button
            type="button"
            className="btn"
            disabled={building}
            onClick={() => setShowMissingDialog(true)}
            title="View ListenBrainz recommendations skipped because they are missing from your library"
          >
            <span>Missing Matches</span>
          </button>

          <button type="button" className="btn btn-ghost" disabled={building} onClick={onNewChain}>
            <SparkChainIcon size={16} />
            <span>New Chain</span>
          </button>
        </div>
      </div>

      {showSchedulePanel && (
        <div
          id="schedule-playlist-drawer"
          className="panel"
          style={{ marginBottom: '1rem', backgroundColor: 'var(--bg-canvas)' }}
        >
          <form
            className="form-stack"
            onSubmit={(e) => {
              e.preventDefault();
              setSavingSchedule(true);
              setScheduleError(null);
              void onUpdateSchedule({
                scheduleIntervalMinutes: scheduleInterval,
                scheduleMode,
                scheduleRotateCount,
                scheduleAutoSync,
              })
                .then(() => setShowSchedulePanel(false))
                .catch((err) =>
                  setScheduleError(
                    err instanceof Error ? err.message : 'Failed to save schedule.',
                  ),
                )
                .finally(() => setSavingSchedule(false));
            }}
          >
            <div className="chain-controls-grid">
              <div className="form-group">
                <label htmlFor="schedule-interval-select">Refresh Schedule</label>
                <select
                  id="schedule-interval-select"
                  value={String(scheduleInterval)}
                  onChange={(e) => setScheduleInterval(Number(e.target.value))}
                >
                  <option value="0">Disabled (manual only)</option>
                  <option value="360">Every 6 hours</option>
                  <option value="720">Every 12 hours</option>
                  <option value="1440">Daily (24 hours)</option>
                  <option value="10080">Weekly (7 days)</option>
                </select>
              </div>

              <div className="form-group">
                <label htmlFor="schedule-mode-select">Refresh Mode</label>
                <select
                  id="schedule-mode-select"
                  value={scheduleMode}
                  onChange={(e) => setScheduleMode(e.target.value as PlaylistScheduleMode)}
                >
                  <option value="regenerate">Regenerate from seed</option>
                  <option value="rotate">Rotate oldest N tracks</option>
                </select>
              </div>

              {scheduleMode === 'rotate' && (
                <div className="form-group">
                  <label htmlFor="schedule-rotate-count">Tracks to rotate</label>
                  <input
                    id="schedule-rotate-count"
                    type="number"
                    min={1}
                    max={100}
                    value={scheduleRotateCount}
                    onChange={(e) => {
                      const n = Math.floor(Number(e.target.value));
                      if (Number.isFinite(n)) {
                        setScheduleRotateCount(Math.max(1, Math.min(100, n)));
                      }
                    }}
                  />
                </div>
              )}
            </div>

            <div className="checkbox-row">
              <input
                id="schedule-auto-sync"
                type="checkbox"
                checked={scheduleAutoSync}
                onChange={(e) => setScheduleAutoSync(e.target.checked)}
              />
              <label htmlFor="schedule-auto-sync">
                Automatically sync updated playlist to Plex after scheduled refresh
              </label>
            </div>

            {scheduleError && (
              <p className="field-error" role="alert">
                <AlertIcon size={15} />
                <span>{scheduleError}</span>
              </p>
            )}

            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
              <button type="submit" className="btn btn-primary" disabled={savingSchedule}>
                {savingSchedule ? 'Saving…' : 'Save Schedule'}
              </button>
              <button
                type="button"
                className="btn"
                disabled={runningSchedule || savingSchedule}
                onClick={() => {
                  setRunningSchedule(true);
                  setScheduleError(null);
                  void onRunScheduleNow()
                    .catch((err) =>
                      setScheduleError(
                        err instanceof Error ? err.message : 'Scheduled refresh failed.',
                      ),
                    )
                    .finally(() => setRunningSchedule(false));
                }}
              >
                {runningSchedule ? 'Running…' : 'Run Now'}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setShowSchedulePanel(false)}
              >
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}

      {showContinuePanel && (
        <div
          id="continue-chain-drawer"
          className="panel"
          style={{ marginBottom: '1rem', backgroundColor: 'var(--bg-canvas)' }}
        >
          <form
            className="form-stack"
            aria-labelledby="continue-chain-heading"
            onSubmit={handleContinueSubmit}
            noValidate
          >
            <h2 id="continue-chain-heading" className="panel-heading" style={{ marginBottom: 0 }}>
              Continue ListenBrainz Chain
            </h2>

            <div className="form-group">
              <label htmlFor="continue-additional-tracks">Additional tracks to add</label>
              <span id="continue-additional-hint" className="field-hint">
                Currently {playlist.tracks.length} tracks. Target total: {previewTotal} (max 200).
              </span>
              <div className="row-actions" style={{ flexWrap: 'wrap', gap: '0.5rem' }}>
                <input
                  ref={additionalInputRef}
                  id="continue-additional-tracks"
                  name="additionalTracks"
                  type="number"
                  inputMode="numeric"
                  required
                  min={1}
                  max={maxAdditional}
                  value={additionalInput}
                  aria-invalid={additionalError ? 'true' : undefined}
                  aria-describedby={
                    additionalError
                      ? 'continue-additional-hint continue-additional-error'
                      : 'continue-additional-hint'
                  }
                  onChange={(e) => {
                    setAdditionalInput(e.target.value);
                    if (additionalError) setAdditionalError(null);
                  }}
                  style={{ maxWidth: '120px' }}
                />
                {continuePresets.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={`btn btn-sm ${additionalInput === String(preset) ? 'btn-primary' : ''}`}
                    onClick={() => {
                      setAdditionalInput(String(preset));
                      setAdditionalError(null);
                    }}
                  >
                    +{preset}
                  </button>
                ))}
              </div>
              {additionalError && (
                <p id="continue-additional-error" className="field-error" role="alert">
                  <AlertIcon size={15} />
                  <span>{additionalError}</span>
                </p>
              )}
            </div>

            <div className="form-group">
              <label htmlFor="continue-seed-track">Seed track for next hop</label>
              <select
                id="continue-seed-track"
                name="seedRatingKey"
                value={continueSeedKey}
                onChange={(e) => setContinueSeedKey(e.target.value)}
              >
                {[...playlist.tracks].reverse().map((track, revIdx) => {
                  const origPos = playlist.tracks.length - revIdx;
                  const isLast = revIdx === 0;
                  return (
                    <option key={track.id} value={track.ratingKey}>
                      {isLast ? `Last track (#${origPos}): ` : `#${origPos}: `}
                      {track.title} — {track.artist}
                    </option>
                  );
                })}
              </select>
            </div>

            <div className="checkbox-row">
              <input
                id="continue-fallback-earlier"
                name="fallbackToEarlierTracks"
                type="checkbox"
                checked={fallbackToEarlier}
                onChange={(e) => setFallbackToEarlier(e.target.checked)}
              />
              <label htmlFor="continue-fallback-earlier">
                Fall back to earlier tracks in this playlist if the seed hits a dead end
              </label>
            </div>

            <ChainControlsPanel
              value={continueControls}
              onChange={setContinueControls}
              filterOptions={filterOptions}
              contextTags={playlistContextTags}
              disabled={building}
            />

            <div className="row-actions">
              <button type="submit" className="btn btn-primary btn-sm" disabled={building}>
                <SparkChainIcon size={15} />
                <span>Start Chaining</span>
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setShowContinuePanel(false)}
              >
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}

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
                  (playlist.seedRatingKeys?.includes(track.ratingKey) ||
                    (playlist.seedRatingKey !== null && idx === 0)) &&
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
                        {track.sourceSeedRatingKey !== null && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-icon"
                            disabled={building || swappingTrackId === track.id}
                            title="Swap with next-best ListenBrainz candidate"
                            aria-label={`Swap ${track.title} with next ListenBrainz match`}
                            onClick={() => void handleSwapClick(track.id)}
                          >
                            <SwapIcon
                              size={15}
                              className={swappingTrackId === track.id ? 'spin' : undefined}
                            />
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          disabled={building || idx === 0}
                          aria-label={`Move ${track.title} up`}
                          onClick={() => void onMoveTrack(idx, -1)}
                        >
                          <ArrowUpIcon size={15} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          disabled={building || idx === playlist.tracks.length - 1}
                          aria-label={`Move ${track.title} down`}
                          onClick={() => void onMoveTrack(idx, 1)}
                        >
                          <ArrowDownIcon size={15} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          disabled={building}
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

      <MissingTracksDialog
        open={showMissingDialog}
        playlistId={playlist.id}
        playlistName={playlist.name}
        hasLidarrConfigured={Boolean(
          defaultControls?.lidarrUrl && defaultControls?.hasLidarrApiKey,
        )}
        onClose={() => setShowMissingDialog(false)}
      />
    </section>
  );
}
