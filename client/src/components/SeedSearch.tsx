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
import {
  AlertIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CheckCircleIcon,
  CloseIcon,
  SearchIcon,
  SparkChainIcon,
} from './Icons';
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

  const [selectedSeeds, setSelectedSeeds] = useState<LibraryTrack[]>([]);
  const [seedMode, setSeedMode] = useState<'blend' | 'bridge'>('blend');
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

  const minLimit = Math.max(2, selectedSeeds.length);

  const validateLimit = (raw: string, currentMin = minLimit): string | null => {
    const trimmed = raw.trim();
    if (!trimmed) {
      return `Enter how many tracks you want in the playlist (between ${currentMin} and 200).`;
    }
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < currentMin || parsed > 200) {
      return `Playlist limit must be a whole number between ${currentMin} and 200.`;
    }
    return null;
  };

  const toggleSeed = (track: LibraryTrack) => {
    setSelectedSeeds((prev) => {
      const exists = prev.some((s) => s.ratingKey === track.ratingKey);
      const next = exists
        ? prev.filter((s) => s.ratingKey !== track.ratingKey)
        : [...prev, track];
      if (limitError) {
        setLimitError(validateLimit(limitValue, Math.max(2, next.length)));
      }
      return next;
    });
    setSeedError(null);
  };

  const moveSeed = (index: number, direction: -1 | 1) => {
    setSelectedSeeds((prev) => {
      const target = index + direction;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(index, 1);
      if (item) next.splice(target, 0, item);
      return next;
    });
  };

  const getDefaultPlaylistPlaceholder = (): string => {
    if (selectedSeeds.length === 0) return 'Late Night Synth Chain';
    const first = selectedSeeds[0]!;
    if (selectedSeeds.length === 1) {
      return `${first.title} — ${first.artist} Radio`;
    }
    const last = selectedSeeds[selectedSeeds.length - 1]!;
    if (seedMode === 'bridge') {
      return `${first.title} → ${last.title} Bridge`;
    }
    if (selectedSeeds.length === 2) {
      return `${first.title} × ${last.title} Blend`;
    }
    return `${first.title} + ${selectedSeeds.length - 1} more Blend`;
  };

  const handleSearchSubmit = (e: FormEvent) => {
    e.preventDefault();
    void runSearch(query);
  };

  const handleBuildSubmit = (e: FormEvent) => {
    e.preventDefault();

    const nextLimitErr = validateLimit(limitValue);
    const nextSeedErr =
      selectedSeeds.length > 0
        ? null
        : 'Select at least one seed track from your Plex library before building a playlist.';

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

    const seedRatingKeys = selectedSeeds.map((s) => s.ratingKey);
    onGenerate({
      seedRatingKey: seedRatingKeys[0]!,
      seedRatingKeys,
      ...(selectedSeeds.length >= 2 ? { seedMode } : {}),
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
            1. Choose Seed Track(s)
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
              const seedIndex = selectedSeeds.findIndex((s) => s.ratingKey === track.ratingKey);
              const isSelected = seedIndex !== -1;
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
                    onClick={() => toggleSeed(track)}
                  >
                    {isSelected ? (
                      <>
                        <CheckCircleIcon size={14} />
                        <span>
                          {selectedSeeds.length > 1 ? `Seed #${seedIndex + 1}` : 'Selected'}{' '}
                          <span className="visually-hidden">
                            {track.title} by {track.artist} (click to remove)
                          </span>
                        </span>
                      </>
                    ) : (
                      <span>
                        {selectedSeeds.length > 0 ? 'Add Seed' : 'Select'}{' '}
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
              <div className="seed-header-row">
                <p className="field-hint">
                  {selectedSeeds.length <= 1
                    ? 'Seed track (select 2 or more tracks on the left to blend or bridge)'
                    : `${selectedSeeds.length} seed tracks selected`}
                </p>
                {selectedSeeds.length > 1 && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setSelectedSeeds([])}
                  >
                    Clear all
                  </button>
                )}
              </div>

              {selectedSeeds.length > 0 ? (
                <ul className="seed-list" role="list">
                  {selectedSeeds.map((seed, idx) => {
                    const roleLabel =
                      selectedSeeds.length >= 2 && seedMode === 'bridge'
                        ? idx === 0
                          ? 'Start'
                          : idx === selectedSeeds.length - 1
                            ? 'End'
                            : `#${idx + 1}`
                        : `#${idx + 1}`;
                    return (
                      <li key={seed.ratingKey} className="seed-preview">
                        {selectedSeeds.length > 1 && (
                          <span className="badge badge-seed">{roleLabel}</span>
                        )}
                        <TrackArt ratingKey={seed.ratingKey} thumb={seed.thumb} />
                        <div className="track-info">
                          <div className="track-title">{seed.title}</div>
                          <div className="track-meta">
                            {seed.artist}
                            {seed.album ? ` · ${seed.album}` : ''}
                          </div>
                        </div>
                        <div className="seed-item-actions">
                          {selectedSeeds.length > 1 && (
                            <>
                              <button
                                type="button"
                                className="btn btn-ghost btn-icon btn-sm"
                                aria-label={`Move ${seed.title} up`}
                                disabled={idx === 0}
                                onClick={() => moveSeed(idx, -1)}
                              >
                                <ArrowUpIcon size={14} />
                              </button>
                              <button
                                type="button"
                                className="btn btn-ghost btn-icon btn-sm"
                                aria-label={`Move ${seed.title} down`}
                                disabled={idx === selectedSeeds.length - 1}
                                onClick={() => moveSeed(idx, 1)}
                              >
                                <ArrowDownIcon size={14} />
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="btn btn-ghost btn-icon btn-sm"
                            aria-label={`Remove ${seed.title} from seeds`}
                            onClick={() => toggleSeed(seed)}
                          >
                            <CloseIcon size={14} />
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <div className="seed-empty">
                  No seed track selected yet. Pick one or more tracks from your library on the left.
                </div>
              )}

              {selectedSeeds.length >= 2 && (
                <fieldset className="seed-mode-fieldset">
                  <legend className="seed-mode-legend">Multi-seed mode</legend>
                  <div className="seed-mode-options">
                    <label className={`seed-mode-option${seedMode === 'blend' ? ' is-active' : ''}`}>
                      <input
                        type="radio"
                        name="seedMode"
                        value="blend"
                        checked={seedMode === 'blend'}
                        onChange={() => setSeedMode('blend')}
                      />
                      <div>
                        <strong>Blend (Interleave)</strong>
                        <span className="field-hint">
                          Alternates hops across all seeds with shared deduplication and cooldown.
                        </span>
                      </div>
                    </label>
                    <label className={`seed-mode-option${seedMode === 'bridge' ? ' is-active' : ''}`}>
                      <input
                        type="radio"
                        name="seedMode"
                        value="bridge"
                        checked={seedMode === 'bridge'}
                        onChange={() => setSeedMode('bridge')}
                      />
                      <div>
                        <strong>Bridge (Start → End)</strong>
                        <span className="field-hint">
                          Chains from {selectedSeeds[0]!.title} toward{' '}
                          {selectedSeeds[selectedSeeds.length - 1]!.title} and lands on it.
                        </span>
                      </div>
                    </label>
                  </div>
                </fieldset>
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
                min={minLimit}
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
                placeholder={getDefaultPlaylistPlaceholder()}
                enterKeyHint="done"
              />
            </div>

            <ChainControlsPanel
              value={chainControls}
              onChange={setChainControls}
              filterOptions={filterOptions}
              contextTags={{
                genres: selectedSeeds.flatMap((t) => t.genres),
                styles: selectedSeeds.flatMap((t) => t.styles),
                moods: selectedSeeds.flatMap((t) => t.moods),
              }}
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
