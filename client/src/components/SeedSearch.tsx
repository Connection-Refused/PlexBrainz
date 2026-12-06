import { useEffect, useRef, useState, type FormEvent } from 'react';
import type {
  GeneratePlaylistRequest,
  LibraryFilterOptions,
  LibraryTrack,
  PublicSettings,
} from '../../../shared/types';
import { formatDuration, searchLibraryTracks } from '../api';
import {
  ChainControlsPanel,
  createInitialChainControls,
  toChainControlOptions,
  type ChainControlsValue,
} from './ChainControlsPanel';
import { AlertIcon, CheckCircleIcon, SearchIcon, SparkChainIcon } from './Icons';
import { TrackArt } from './TrackArt';

interface SeedSearchProps {
  libraryTrackCount: number;
  building: boolean;
  filterOptions: LibraryFilterOptions | null;
  defaultControls: PublicSettings | null;
  onGenerate: (params: GeneratePlaylistRequest) => void;
  onOpenSettings: () => void;
  onSyncNow: () => void;
  syncing: boolean;
}

const LIMIT_PRESETS = [10, 20, 30, 50];

export function SeedSearch({
  libraryTrackCount,
  building,
  filterOptions,
  defaultControls,
  onGenerate,
  onOpenSettings,
  onSyncNow,
  syncing,
}: SeedSearchProps) {
  const [query, setQuery] = useState('');
  const [tracks, setTracks] = useState<LibraryTrack[]>([]);
  const [total, setTotal] = useState(0);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [selectedSeed, setSelectedSeed] = useState<LibraryTrack | null>(null);
  const [limitValue, setLimitValue] = useState('20');
  const [playlistName, setPlaylistName] = useState('');
  const [chainControls, setChainControls] = useState<ChainControlsValue>(() =>
    createInitialChainControls({
      artistCooldown: defaultControls?.defaultArtistCooldown,
      discoveryBias: defaultControls?.defaultDiscoveryBias,
      similarLimit: defaultControls?.defaultSimilarLimit,
    }),
  );

  useEffect(() => {
    if (!defaultControls) return;
    setChainControls((prev) => ({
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

  const [seedError, setSeedError] = useState<string | null>(null);
  const [limitError, setLimitError] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const limitInputRef = useRef<HTMLInputElement>(null);

  const runSearch = async (searchTerm: string) => {
    setSearching(true);
    setSearchError(null);
    try {
      const res = await searchLibraryTracks(searchTerm, 40, 0);
      setTracks(res.tracks);
      setTotal(res.total);
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : 'Failed to search library');
    } finally {
      setSearching(false);
    }
  };

  useEffect(() => {
    const timer = setTimeout(() => {
      void runSearch(query);
    }, 180);
    return () => clearTimeout(timer);
  }, [query, libraryTrackCount]);

  const validateLimit = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (!trimmed) {
      return 'Enter how many tracks you want in the playlist (between 2 and 200).';
    }
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < 2 || parsed > 200) {
      return 'Playlist limit must be a whole number between 2 and 200.';
    }
    return null;
  };

  const handleSearchSubmit = (e: FormEvent) => {
    e.preventDefault();
    void runSearch(query);
  };

  const handleBuildSubmit = (e: FormEvent) => {
    e.preventDefault();

    const nextLimitErr = validateLimit(limitValue);
    const nextSeedErr = selectedSeed
      ? null
      : 'Select a seed track from your Plex library before building a playlist.';

    setSeedError(nextSeedErr);
    setLimitError(nextLimitErr);

    if (nextSeedErr) {
      searchInputRef.current?.focus();
      return;
    }
    if (nextLimitErr) {
      limitInputRef.current?.focus();
      return;
    }

    onGenerate({
      seedRatingKey: selectedSeed!.ratingKey,
      limit: Number(limitValue.trim()),
      name: playlistName.trim() || undefined,
      ...toChainControlOptions(chainControls),
    });
  };

  return (
    <div className="form-stack">
      {libraryTrackCount === 0 && (
        <div className="banner banner-info">
          <div className="banner-body">
            <AlertIcon size={18} />
            <div>
              <strong>Your local Plex music cache is empty.</strong>
              <p className="field-hint" style={{ marginTop: '0.2rem' }}>
                Configure your Plex Server URL and Plex Token in Settings, then sync your music
                library to start chaining playlists via ListenBrainz.
              </p>
            </div>
          </div>
          <div className="banner-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={onOpenSettings}>
              Open Settings
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={onSyncNow}
              disabled={syncing}
            >
              {syncing ? 'Syncing…' : 'Sync Library Now'}
            </button>
          </div>
        </div>
      )}

      <div className="builder-grid">
        <section className="panel">
          <h2 id="seed-search-heading" className="panel-heading">
            1. Choose a Seed Track
          </h2>

          <search>
            <form
              className="search-form"
              action="/api/library/tracks"
              method="GET"
              aria-labelledby="seed-search-heading"
              onSubmit={handleSearchSubmit}
            >
              <div className="form-group">
                <label htmlFor="seed-query">Search tracks, artists, or albums</label>
                <span id="seed-query-hint" className="field-hint">
                  Searches your local SQLite Plex music cache instantly.
                </span>
                <input
                  ref={searchInputRef}
                  id="seed-query"
                  name="q"
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && e.nativeEvent.isComposing) {
                      e.preventDefault();
                    }
                  }}
                  aria-describedby="seed-query-hint"
                  placeholder="e.g. Daft Punk, Digital Love, Discovery"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="search"
                />
              </div>
              <button type="submit" className="btn">
                <SearchIcon size={16} />
                <span>Search</span>
              </button>
            </form>
          </search>

          {searchError && (
            <p className="field-error" role="alert">
              <AlertIcon size={15} />
              <span>{searchError}</span>
            </p>
          )}

          <p className="field-hint" style={{ marginBottom: '0.65rem' }}>
            {searching
              ? 'Searching cached tracks…'
              : total === 0
                ? 'No matching tracks found in your local library.'
                : `Showing ${tracks.length} of ${total.toLocaleString()} matching ${total === 1 ? 'track' : 'tracks'}.`}
          </p>

          <ul className="track-results scroller" role="list">
            {tracks.map((track) => {
              const isSelected = selectedSeed?.ratingKey === track.ratingKey;
              return (
                <li
                  key={track.ratingKey}
                  className={`track-result-item${isSelected ? ' is-selected' : ''}`}
                >
                  <TrackArt ratingKey={track.ratingKey} thumb={track.thumb} />
                  <div className="track-info">
                    <div className="track-title">{track.title}</div>
                    <div className="track-meta">
                      {track.artist}
                      {track.album ? ` · ${track.album}` : ''}
                    </div>
                  </div>
                  <span className="track-duration">{formatDuration(track.durationMs)}</span>
                  <button
                    type="button"
                    className={`btn btn-sm${isSelected ? ' btn-primary' : ''}`}
                    aria-pressed={isSelected}
                    onClick={() => {
                      setSelectedSeed(track);
                      setSeedError(null);
                    }}
                  >
                    {isSelected ? (
                      <>
                        <CheckCircleIcon size={14} />
                        <span>
                          Selected{' '}
                          <span className="visually-hidden">
                            {track.title} by {track.artist}
                          </span>
                        </span>
                      </>
                    ) : (
                      <span>
                        Select{' '}
                        <span className="visually-hidden">
                          {track.title} by {track.artist} as seed
                        </span>
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>

        <section className="panel">
          <h2 id="chain-config-heading" className="panel-heading">
            2. Configure Playlist
          </h2>

          <form
            className="form-stack"
            action="/api/playlists/generate"
            method="POST"
            aria-labelledby="chain-config-heading"
            noValidate
            onSubmit={handleBuildSubmit}
          >
            <div>
              <p className="field-hint" style={{ marginBottom: '0.45rem' }}>
                Seed track (track #1 of your playlist)
              </p>
              {selectedSeed ? (
                <div className="seed-preview">
                  <TrackArt ratingKey={selectedSeed.ratingKey} thumb={selectedSeed.thumb} />
                  <div className="track-info">
                    <div className="track-title">{selectedSeed.title}</div>
                    <div className="track-meta">
                      {selectedSeed.artist}
                      {selectedSeed.album ? ` · ${selectedSeed.album}` : ''}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="seed-empty">
                  No seed track selected yet. Pick any track from your library on the left.
                </div>
              )}
              {seedError && (
                <p className="field-error" role="alert">
                  <AlertIcon size={15} />
                  <span>{seedError}</span>
                </p>
              )}
            </div>

            <div className="form-group">
              <label htmlFor="playlist-limit">
                Playlist size (tracks)
                <span className="required-mark" aria-hidden="true">
                  *
                </span>
              </label>
              <span id="playlist-limit-hint" className="field-hint">
                Enter a whole number between 2 and 200. Each added track becomes the next
                ListenBrainz seed.
              </span>
              <input
                ref={limitInputRef}
                id="playlist-limit"
                name="limit"
                type="number"
                inputMode="numeric"
                min={2}
                max={200}
                step={1}
                required
                value={limitValue}
                aria-invalid={limitError ? 'true' : undefined}
                aria-describedby={
                  limitError ? 'playlist-limit-hint playlist-limit-error' : 'playlist-limit-hint'
                }
                onChange={(e) => {
                  setLimitValue(e.target.value);
                  if (limitError) {
                    setLimitError(validateLimit(e.target.value));
                  }
                }}
                onBlur={(e) => setLimitError(validateLimit(e.target.value))}
                enterKeyHint="next"
              />
              {limitError && (
                <p id="playlist-limit-error" className="field-error" role="alert">
                  <AlertIcon size={15} />
                  <span>{limitError}</span>
                </p>
              )}

              <div className="preset-row" role="group" aria-label="Playlist size presets">
                {LIMIT_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      setLimitValue(String(preset));
                      setLimitError(null);
                    }}
                  >
                    {preset} tracks
                  </button>
                ))}
              </div>
            </div>

            <div className="form-group">
              <label htmlFor="playlist-name">Playlist name (optional)</label>
              <span id="playlist-name-hint" className="field-hint">
                Leave blank to auto-name from your seed track.
              </span>
              <input
                id="playlist-name"
                name="name"
                type="text"
                maxLength={200}
                value={playlistName}
                onChange={(e) => setPlaylistName(e.target.value)}
                aria-describedby="playlist-name-hint"
                placeholder={
                  selectedSeed
                    ? `${selectedSeed.title} — ${selectedSeed.artist} Radio`
                    : 'Late Night Synth Chain'
                }
                enterKeyHint="done"
              />
            </div>

            <ChainControlsPanel
              value={chainControls}
              onChange={setChainControls}
              filterOptions={filterOptions}
              disabled={building}
            />

            <button type="submit" className="btn btn-primary" disabled={building}>
              <SparkChainIcon size={17} />
              <span>{building ? 'Building Playlist…' : 'Build Playlist'}</span>
            </button>
          </form>
        </section>
      </div>
    </div>
  );
}
