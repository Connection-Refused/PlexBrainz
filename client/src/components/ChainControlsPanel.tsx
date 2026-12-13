import { useId, useState } from 'react';
import type {
  ChainControlOptions,
  ChainFilters,
  LibraryFilterOptions,
} from '../../../shared/types';

export interface ChainControlsValue {
  artistCooldown: number;
  discoveryBias: number;
  similarLimit: number;
  backtrackDepth: number;
  genres: string[];
  styles: string[];
  moods: string[];
  yearMin: string;
  yearMax: string;
}

export function createInitialChainControls(defaults?: {
  artistCooldown?: number;
  discoveryBias?: number;
  similarLimit?: number;
  backtrackDepth?: number;
}): ChainControlsValue {
  return {
    artistCooldown: defaults?.artistCooldown ?? 2,
    discoveryBias: defaults?.discoveryBias ?? 0,
    similarLimit: defaults?.similarLimit ?? 100,
    backtrackDepth: defaults?.backtrackDepth ?? 3,
    genres: [],
    styles: [],
    moods: [],
    yearMin: '',
    yearMax: '',
  };
}

export function toChainControlOptions(value: ChainControlsValue): ChainControlOptions {
  const yearMinNum = value.yearMin.trim() ? Number(value.yearMin.trim()) : null;
  const yearMaxNum = value.yearMax.trim() ? Number(value.yearMax.trim()) : null;

  const filters: ChainFilters = {};
  if (value.genres.length > 0) filters.genres = value.genres;
  if (value.styles.length > 0) filters.styles = value.styles;
  if (value.moods.length > 0) filters.moods = value.moods;
  if (yearMinNum !== null && Number.isInteger(yearMinNum)) filters.yearMin = yearMinNum;
  if (yearMaxNum !== null && Number.isInteger(yearMaxNum)) filters.yearMax = yearMaxNum;

  const hasFilters = Object.keys(filters).length > 0;
  return {
    artistCooldown: value.artistCooldown,
    discoveryBias: value.discoveryBias,
    similarLimit: value.similarLimit,
    backtrackDepth: value.backtrackDepth,
    ...(hasFilters ? { filters } : {}),
  };
}

export function formatDiscoveryBiasLabel(bias: number): string {
  const pct = Math.round(bias * 100);
  if (pct === 0) return '0% — Focused (top ListenBrainz match)';
  if (pct <= 25) return `${pct}% — Subtle variety`;
  if (pct <= 50) return `${pct}% — Balanced`;
  if (pct <= 75) return `${pct}% — Exploratory`;
  return `${pct}% — Adventurous (deep cuts & artist variety)`;
}

export interface ChainContextTags {
  genres?: string[];
  styles?: string[];
  moods?: string[];
}

interface ChainControlsPanelProps {
  value: ChainControlsValue;
  onChange: (next: ChainControlsValue) => void;
  filterOptions: LibraryFilterOptions | null;
  contextTags?: ChainContextTags;
  disabled?: boolean;
}

export function ChainControlsPanel({
  value,
  onChange,
  filterOptions,
  contextTags,
  disabled = false,
}: ChainControlsPanelProps) {
  const baseId = useId();
  const [tagFilterQuery, setTagFilterQuery] = useState('');

  const activeFilterCount =
    value.genres.length +
    value.styles.length +
    value.moods.length +
    (value.yearMin.trim() ? 1 : 0) +
    (value.yearMax.trim() ? 1 : 0);

  const toggleTag = (category: 'genres' | 'styles' | 'moods', tag: string) => {
    const current = value[category];
    const exists = current.includes(tag);
    onChange({
      ...value,
      [category]: exists ? current.filter((t) => t !== tag) : [...current, tag],
    });
  };

  const clearFilters = () => {
    onChange({
      ...value,
      genres: [],
      styles: [],
      moods: [],
      yearMin: '',
      yearMax: '',
    });
  };

  const biasPercent = Math.round(value.discoveryBias * 100);
  const biasText = formatDiscoveryBiasLabel(value.discoveryBias);
  const normalizedTagQuery = tagFilterQuery.trim().toLowerCase();

  const filterTagList = (
    tags: string[] | undefined,
    selected: string[],
    context: string[] | undefined,
  ) => {
    const dedupedAll: string[] = [];
    const seen = new Set<string>();
    const addUnique = (list: string[] | undefined) => {
      if (!list) return;
      for (const item of list) {
        const key = item.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          dedupedAll.push(item);
        }
      }
    };

    // Prioritize selected tags and seed/playlist context tags so they are always visible
    addUnique(selected);
    addUnique(context);
    addUnique(tags);

    if (dedupedAll.length === 0) return [];
    const filtered = normalizedTagQuery
      ? dedupedAll.filter(
          (t) =>
            selected.includes(t) || t.toLowerCase().includes(normalizedTagQuery),
        )
      : dedupedAll;
    return filtered.slice(0, 60);
  };

  const visibleGenres = filterTagList(filterOptions?.genres, value.genres, contextTags?.genres);
  const visibleStyles = filterTagList(filterOptions?.styles, value.styles, contextTags?.styles);
  const visibleMoods = filterTagList(filterOptions?.moods, value.moods, contextTags?.moods);
  const hasAnyTagOptions =
    (filterOptions?.genres.length ?? 0) > 0 ||
    (filterOptions?.styles.length ?? 0) > 0 ||
    (filterOptions?.moods.length ?? 0) > 0 ||
    (contextTags?.genres?.length ?? 0) > 0 ||
    (contextTags?.styles?.length ?? 0) > 0 ||
    (contextTags?.moods?.length ?? 0) > 0;

  return (
    <details className="chain-controls-details">
      <summary className="chain-controls-summary">
        <span className="chain-controls-summary-title">Chaining Controls &amp; Filters</span>
        <span className="chain-controls-summary-meta">
          Cooldown: {value.artistCooldown === 0 ? 'Off' : `${value.artistCooldown} hops`} · Bias:{' '}
          {biasPercent}%
          {value.backtrackDepth > 0 ? ` · Backtrack: ${value.backtrackDepth}` : ''}
          {activeFilterCount > 0 ? ` · ${activeFilterCount} filter${activeFilterCount === 1 ? '' : 's'}` : ''}
        </span>
      </summary>

      <div className="chain-controls-body">
        <div className="chain-controls-grid">
          <div className="form-group">
            <label htmlFor={`${baseId}-cooldown`}>Artist cooldown (hops)</label>
            <span id={`${baseId}-cooldown-hint`} className="field-hint">
              Hops before an artist can repeat (0 disables cooldown).
            </span>
            <input
              id={`${baseId}-cooldown`}
              type="number"
              inputMode="numeric"
              min={0}
              max={20}
              step={1}
              disabled={disabled}
              value={value.artistCooldown}
              aria-describedby={`${baseId}-cooldown-hint`}
              onChange={(e) => {
                const parsed = Math.floor(Number(e.target.value));
                if (Number.isFinite(parsed)) {
                  onChange({ ...value, artistCooldown: Math.min(20, Math.max(0, parsed)) });
                }
              }}
            />
          </div>

          <div className="form-group">
            <label htmlFor={`${baseId}-similar-limit`}>Candidates per hop</label>
            <span id={`${baseId}-similar-hint`} className="field-hint">
              ListenBrainz similar tracks checked per hop (20–200).
            </span>
            <input
              id={`${baseId}-similar-limit`}
              type="number"
              inputMode="numeric"
              min={20}
              max={200}
              step={20}
              disabled={disabled}
              value={value.similarLimit}
              aria-describedby={`${baseId}-similar-hint`}
              onChange={(e) => {
                const parsed = Math.floor(Number(e.target.value));
                if (Number.isFinite(parsed)) {
                  onChange({ ...value, similarLimit: Math.min(200, Math.max(20, parsed)) });
                }
              }}
            />
          </div>

          <div className="form-group">
            <label htmlFor={`${baseId}-backtrack-depth`}>Dead-end backtrack depth</label>
            <span id={`${baseId}-backtrack-hint`} className="field-hint">
              Prior tracks to step back through on dead ends (0 disables).
            </span>
            <input
              id={`${baseId}-backtrack-depth`}
              type="number"
              inputMode="numeric"
              min={0}
              max={20}
              step={1}
              disabled={disabled}
              value={value.backtrackDepth}
              aria-describedby={`${baseId}-backtrack-hint`}
              onChange={(e) => {
                const parsed = Math.floor(Number(e.target.value));
                if (Number.isFinite(parsed)) {
                  onChange({ ...value, backtrackDepth: Math.min(20, Math.max(0, parsed)) });
                }
              }}
            />
          </div>
        </div>

        <div className="form-group">
          <div className="slider-header">
            <label htmlFor={`${baseId}-bias`}>Discovery bias</label>
            <span className="field-hint" style={{ fontWeight: 500 }}>
              {biasText}
            </span>
          </div>
          <input
            id={`${baseId}-bias`}
            className="chain-range-slider"
            type="range"
            min={0}
            max={100}
            step={25}
            disabled={disabled}
            value={biasPercent}
            aria-valuetext={biasText}
            onChange={(e) => {
              const pct = Number(e.target.value);
              if (Number.isFinite(pct)) {
                onChange({ ...value, discoveryBias: Math.min(1, Math.max(0, pct / 100)) });
              }
            }}
          />
          <div className="slider-scale" aria-hidden="true">
            <span>Focused</span>
            <span>Balanced</span>
            <span>Adventurous</span>
          </div>
        </div>

        <div className="chain-filters-section">
          <div className="chain-filters-header">
            <span className="chain-filters-title">Metadata Filters (optional)</span>
            {activeFilterCount > 0 && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={clearFilters}
                disabled={disabled}
              >
                Clear filters ({activeFilterCount})
              </button>
            )}
          </div>

          <div className="chain-controls-grid">
            <div className="form-group">
              <label htmlFor={`${baseId}-year-min`}>Year from</label>
              <input
                id={`${baseId}-year-min`}
                type="number"
                inputMode="numeric"
                min={1900}
                max={2100}
                disabled={disabled}
                placeholder={filterOptions?.yearMin ? String(filterOptions.yearMin) : 'e.g. 1980'}
                value={value.yearMin}
                onChange={(e) => onChange({ ...value, yearMin: e.target.value })}
              />
            </div>

            <div className="form-group">
              <label htmlFor={`${baseId}-year-max`}>Year to</label>
              <input
                id={`${baseId}-year-max`}
                type="number"
                inputMode="numeric"
                min={1900}
                max={2100}
                disabled={disabled}
                placeholder={filterOptions?.yearMax ? String(filterOptions.yearMax) : 'e.g. 1999'}
                value={value.yearMax}
                onChange={(e) => onChange({ ...value, yearMax: e.target.value })}
              />
            </div>
          </div>

          {hasAnyTagOptions && (
            <>
              <div className="form-group" style={{ marginTop: '0.5rem' }}>
                <label htmlFor={`${baseId}-tag-search`} className="visually-hidden">
                  Filter genres, styles, or moods
                </label>
                <input
                  id={`${baseId}-tag-search`}
                  type="search"
                  disabled={disabled}
                  value={tagFilterQuery}
                  onChange={(e) => setTagFilterQuery(e.target.value)}
                  placeholder="Filter available genres, styles, or moods…"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
              </div>

              {visibleGenres.length > 0 && (
                <div className="tag-filter-group">
                  <span className="tag-filter-label">Genres</span>
                  <div className="tag-chip-list" role="group" aria-label="Genre filters">
                    {visibleGenres.map((genre) => {
                      const active = value.genres.includes(genre);
                      return (
                        <button
                          key={genre}
                          type="button"
                          disabled={disabled}
                          aria-pressed={active}
                          className={`tag-chip${active ? ' is-active' : ''}`}
                          onClick={() => toggleTag('genres', genre)}
                        >
                          {genre}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {visibleStyles.length > 0 && (
                <div className="tag-filter-group">
                  <span className="tag-filter-label">Styles</span>
                  <div className="tag-chip-list" role="group" aria-label="Style filters">
                    {visibleStyles.map((style) => {
                      const active = value.styles.includes(style);
                      return (
                        <button
                          key={style}
                          type="button"
                          disabled={disabled}
                          aria-pressed={active}
                          className={`tag-chip${active ? ' is-active' : ''}`}
                          onClick={() => toggleTag('styles', style)}
                        >
                          {style}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {visibleMoods.length > 0 && (
                <div className="tag-filter-group">
                  <span className="tag-filter-label">Moods</span>
                  <div className="tag-chip-list" role="group" aria-label="Mood filters">
                    {visibleMoods.map((mood) => {
                      const active = value.moods.includes(mood);
                      return (
                        <button
                          key={mood}
                          type="button"
                          disabled={disabled}
                          aria-pressed={active}
                          className={`tag-chip${active ? ' is-active' : ''}`}
                          onClick={() => toggleTag('moods', mood)}
                        >
                          {mood}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </details>
  );
}
