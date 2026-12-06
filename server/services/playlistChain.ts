import type { TrackRepo } from '../db/trackRepo.js';
import type { PlaylistRepo } from '../db/playlistRepo.js';
import type {
  ListenBrainzClient,
  ListenBrainzSimilarTrack,
} from './listenbrainzClient.js';
import type { LogBuffer } from './logBuffer.js';
import { buildCanonicalTrackKey, normalizeExact } from './normalize.js';
import type {
  ChainControlOptions,
  ChainFilters,
  ChainStepEvent,
  ChainStopReason,
  LibraryTrack,
  PlaylistDetail,
  PlaylistStatus,
  PlaylistTrack,
} from '../../shared/types.js';

export interface PlaylistChainOptions {
  /** Number of similar candidates requested from ListenBrainz per hop */
  similarLimit?: number;
  /** Polite delay between ListenBrainz API calls (ms) */
  requestDelayMs?: number;
  /** Max allowed playlist size */
  maxLimit?: number;
  /** Number of recent hops before an artist can be repeated (0 disables cooldown) */
  artistCooldown?: number;
  /** Variety tuning from 0 (strict top match) to 1 (adventurous deep cuts) */
  discoveryBias?: number;
  /** Dynamic defaults provider (e.g. from SettingsRepo) */
  getDefaultControls?: () => {
    artistCooldown?: number;
    discoveryBias?: number;
    similarLimit?: number;
  };
  /** Optional RNG override for deterministic testing */
  randomFn?: () => number;
  logger?: LogBuffer;
}

export interface GeneratePlaylistParams extends ChainControlOptions {
  seedRatingKey: string;
  limit: number;
  name?: string;
  onEvent?: (event: ChainStepEvent) => void;
  signal?: AbortSignal;
}

export interface ContinuePlaylistParams extends ChainControlOptions {
  playlistId: number;
  additionalTracks?: number;
  targetLimit?: number;
  seedRatingKey?: string;
  fallbackToEarlierTracks?: boolean;
  onEvent?: (event: ChainStepEvent) => void;
  signal?: AbortSignal;
}

export interface GeneratePlaylistResult {
  playlist: PlaylistDetail;
  stopReason: ChainStopReason;
  hopsPerformed: number;
  totalCandidatesChecked: number;
  totalSkippedMissing: number;
  totalSkippedDuplicate: number;
  totalSkippedFiltered: number;
}

interface NormalizedChainFilters {
  genres: Set<string>;
  styles: Set<string>;
  moods: Set<string>;
  yearMin: number | null;
  yearMax: number | null;
  active: boolean;
}

interface ResolvedChainConfig {
  artistCooldown: number;
  discoveryBias: number;
  similarLimit: number;
  filters: NormalizedChainFilters;
}

function normalizeTagSet(tags?: string[]): Set<string> {
  const out = new Set<string>();
  if (!tags) return out;
  for (const tag of tags) {
    const trimmed = tag.trim().toLowerCase();
    if (trimmed) out.add(trimmed);
  }
  return out;
}

function normalizeFilters(raw?: ChainFilters): NormalizedChainFilters {
  const genres = normalizeTagSet(raw?.genres);
  const styles = normalizeTagSet(raw?.styles);
  const moods = normalizeTagSet(raw?.moods);
  const yearMin =
    raw?.yearMin !== undefined && raw.yearMin !== null && Number.isFinite(Number(raw.yearMin))
      ? Math.floor(Number(raw.yearMin))
      : null;
  const yearMax =
    raw?.yearMax !== undefined && raw.yearMax !== null && Number.isFinite(Number(raw.yearMax))
      ? Math.floor(Number(raw.yearMax))
      : null;

  if (yearMin !== null && yearMax !== null && yearMin > yearMax) {
    throw new Error('yearMin cannot be greater than yearMax.');
  }

  return {
    genres,
    styles,
    moods,
    yearMin,
    yearMax,
    active:
      genres.size > 0 ||
      styles.size > 0 ||
      moods.size > 0 ||
      yearMin !== null ||
      yearMax !== null,
  };
}

function matchesFilters(track: LibraryTrack, filters: NormalizedChainFilters): boolean {
  if (!filters.active) return true;

  if (filters.genres.size > 0) {
    const hasGenre = track.genres.some((g) => filters.genres.has(g.toLowerCase()));
    if (!hasGenre) return false;
  }
  if (filters.styles.size > 0) {
    const hasStyle = track.styles.some((s) => filters.styles.has(s.toLowerCase()));
    if (!hasStyle) return false;
  }
  if (filters.moods.size > 0) {
    const hasMood = track.moods.some((m) => filters.moods.has(m.toLowerCase()));
    if (!hasMood) return false;
  }
  if (filters.yearMin !== null) {
    if (track.year === null || track.year < filters.yearMin) return false;
  }
  if (filters.yearMax !== null) {
    if (track.year === null || track.year > filters.yearMax) return false;
  }
  return true;
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class PlaylistChainService {
  private readonly explicitSimilarLimit?: number;
  private readonly requestDelayMs: number;
  private readonly maxLimit: number;
  private readonly explicitArtistCooldown?: number;
  private readonly explicitDiscoveryBias?: number;
  private readonly getDefaultControls?: PlaylistChainOptions['getDefaultControls'];
  private readonly randomFn: () => number;
  private readonly logger?: LogBuffer;

  constructor(
    private readonly trackRepo: TrackRepo,
    private readonly playlistRepo: PlaylistRepo,
    private readonly listenBrainzClient: ListenBrainzClient,
    options: PlaylistChainOptions = {},
  ) {
    this.explicitSimilarLimit = options.similarLimit;
    this.requestDelayMs = options.requestDelayMs ?? 150;
    this.maxLimit = options.maxLimit ?? 200;
    this.explicitArtistCooldown = options.artistCooldown;
    this.explicitDiscoveryBias = options.discoveryBias;
    this.getDefaultControls = options.getDefaultControls;
    this.randomFn = options.randomFn ?? Math.random;
    this.logger = options.logger;
  }

  private resolveRunConfig(overrides: ChainControlOptions): ResolvedChainConfig {
    const defaults = this.getDefaultControls?.();

    const rawCooldown =
      overrides.artistCooldown ??
      this.explicitArtistCooldown ??
      defaults?.artistCooldown ??
      2;
    const artistCooldown = Math.floor(Number(rawCooldown));
    if (!Number.isFinite(artistCooldown) || artistCooldown < 0 || artistCooldown > 20) {
      throw new Error('artistCooldown must be an integer between 0 and 20.');
    }

    const rawBias =
      overrides.discoveryBias ??
      this.explicitDiscoveryBias ??
      defaults?.discoveryBias ??
      0;
    const discoveryBias = Number(rawBias);
    if (!Number.isFinite(discoveryBias) || discoveryBias < 0 || discoveryBias > 1) {
      throw new Error('discoveryBias must be a number between 0 and 1.');
    }

    const rawSimilarLimit =
      overrides.similarLimit ??
      this.explicitSimilarLimit ??
      defaults?.similarLimit ??
      100;
    const similarLimit = Math.floor(Number(rawSimilarLimit));
    if (!Number.isFinite(similarLimit) || similarLimit < 1 || similarLimit > 200) {
      throw new Error('similarLimit must be an integer between 1 and 200.');
    }

    return {
      artistCooldown,
      discoveryBias,
      similarLimit,
      filters: normalizeFilters(overrides.filters),
    };
  }

  private isArtistOnCooldown(
    artist: string,
    recentArtists: string[],
    artistCooldown: number,
  ): boolean {
    if (artistCooldown <= 0 || recentArtists.length === 0) return false;
    const norm = normalizeExact(artist);
    return norm ? recentArtists.includes(norm) : false;
  }

  private pushRecentArtist(
    recentArtists: string[],
    artist: string,
    artistCooldown: number,
  ): void {
    if (artistCooldown <= 0) return;
    const norm = normalizeExact(artist);
    if (!norm) return;
    recentArtists.push(norm);
    while (recentArtists.length > artistCooldown) {
      recentArtists.shift();
    }
  }

  private selectCandidate<T extends { track: LibraryTrack; score: number }>(
    candidates: T[],
    discoveryBias: number,
    usedArtistCounts: ReadonlyMap<string, number>,
  ): T | null {
    if (candidates.length === 0) return null;
    if (discoveryBias <= 0 || candidates.length === 1) {
      return candidates[0]!;
    }

    const exponent = Math.max(0.25, 2 - discoveryBias * 1.5);
    const weights = candidates.map((cand, index) => {
      const normArtist = normalizeExact(cand.track.artist);
      const priorCount = normArtist ? (usedArtistCounts.get(normArtist) ?? 0) : 0;
      const artistPenalty = priorCount > 0 ? discoveryBias * 0.4 * Math.min(priorCount, 3) : 0;
      const rankFactor = 1 / (1 + index * (0.35 * (1 - discoveryBias * 0.7)));
      const effective = Math.max(0.03, (cand.score * rankFactor) - artistPenalty);
      return Math.pow(effective, exponent);
    });

    const totalWeight = weights.reduce((sum, w) => sum + w, 0);
    if (totalWeight <= 0) return candidates[0]!;

    let roll = this.randomFn() * totalWeight;
    for (let i = 0; i < candidates.length; i += 1) {
      roll -= weights[i]!;
      if (roll <= 0) return candidates[i]!;
    }
    return candidates[candidates.length - 1]!;
  }

  private matchSimilarRecordings(
    similar: ListenBrainzSimilarTrack[],
    usedRatingKeys: Set<string>,
    usedCanonicalKeys: Set<string>,
    recentArtists: string[],
    usedArtistCounts: ReadonlyMap<string, number>,
    config: ResolvedChainConfig,
  ): {
    freshMatch: { track: LibraryTrack; score: number; rank: number } | null;
    cooldownFallback: { track: LibraryTrack; score: number; rank: number } | null;
    checked: number;
    skippedMissing: number;
    skippedDuplicate: number;
    skippedFiltered: number;
  } {
    const poolSize = config.discoveryBias > 0 ? 1 + Math.round(config.discoveryBias * 7) : 1;
    const freshPool: Array<{ track: LibraryTrack; score: number; rank: number }> = [];
    let cooldownFallback: { track: LibraryTrack; score: number; rank: number } | null = null;
    let checked = 0;
    let skippedMissing = 0;
    let skippedDuplicate = 0;
    let skippedFiltered = 0;

    for (let i = 0; i < similar.length; i += 1) {
      const candidate = similar[i]!;
      checked += 1;

      const candidateCanonical = buildCanonicalTrackKey(candidate.artist, candidate.name);
      if (usedCanonicalKeys.has(candidateCanonical)) {
        skippedDuplicate += 1;
        continue;
      }

      let localMatch =
        (candidate.mbid
          ? this.trackRepo.findByMbid(candidate.mbid, usedRatingKeys)
          : null) ??
        this.trackRepo.findMatch(candidate.artist, candidate.name, usedRatingKeys);

      if (!localMatch) {
        const anyLocal =
          (candidate.mbid ? this.trackRepo.findByMbid(candidate.mbid) : null) ??
          this.trackRepo.findMatch(candidate.artist, candidate.name);
        if (anyLocal) {
          skippedDuplicate += 1;
        } else {
          skippedMissing += 1;
        }
        continue;
      }

      const localCanonical = buildCanonicalTrackKey(localMatch.artist, localMatch.title);
      if (usedRatingKeys.has(localMatch.ratingKey) || usedCanonicalKeys.has(localCanonical)) {
        skippedDuplicate += 1;
        continue;
      }

      if (!localMatch.mbid && candidate.mbid) {
        this.trackRepo.setMbid(localMatch.ratingKey, candidate.mbid);
        localMatch = { ...localMatch, mbid: candidate.mbid };
      }

      if (!matchesFilters(localMatch, config.filters)) {
        skippedFiltered += 1;
        continue;
      }

      const picked = { track: localMatch, score: candidate.match, rank: i + 1 };
      if (this.isArtistOnCooldown(localMatch.artist, recentArtists, config.artistCooldown)) {
        if (!cooldownFallback) {
          cooldownFallback = picked;
        }
        continue;
      }

      freshPool.push(picked);
      if (freshPool.length >= poolSize) {
        break;
      }
    }

    const freshMatch = this.selectCandidate(
      freshPool,
      config.discoveryBias,
      usedArtistCounts,
    );

    return {
      freshMatch,
      cooldownFallback,
      checked,
      skippedMissing,
      skippedDuplicate,
      skippedFiltered,
    };
  }

  private computeAnchorAffinity(anchor: LibraryTrack, candidate: LibraryTrack): number {
    const anchorGenres = new Set(anchor.genres.map((g) => g.toLowerCase()));
    const anchorStyles = new Set(anchor.styles.map((s) => s.toLowerCase()));
    const anchorMoods = new Set(anchor.moods.map((m) => m.toLowerCase()));
    let bonus = 0;

    for (const g of candidate.genres) {
      if (anchorGenres.has(g.toLowerCase())) bonus += 0.15;
    }
    for (const s of candidate.styles) {
      if (anchorStyles.has(s.toLowerCase())) bonus += 0.12;
    }
    for (const m of candidate.moods) {
      if (anchorMoods.has(m.toLowerCase())) bonus += 0.1;
    }
    if (anchor.year !== null && candidate.year !== null) {
      const diff = Math.abs(anchor.year - candidate.year);
      if (diff <= 5) bonus += 0.1;
      else if (diff <= 12) bonus += 0.05;
    }
    return bonus;
  }

  private async trySimilarArtistsTier(params: {
    currentSeed: LibraryTrack;
    anchorSeed: LibraryTrack;
    usedRatingKeys: Set<string>;
    usedCanonicalKeys: Set<string>;
    recentArtists: string[];
    usedArtistCounts: ReadonlyMap<string, number>;
    config: ResolvedChainConfig;
    signal?: AbortSignal;
  }): Promise<{
    freshMatch: { track: LibraryTrack; score: number; rank: number; source: string } | null;
    cooldownFallback: { track: LibraryTrack; score: number; rank: number; source: string } | null;
    skippedFiltered: number;
  }> {
    let artistMbid = params.currentSeed.artistMbid;
    if (!artistMbid) {
      artistMbid = await this.listenBrainzClient.resolveArtistMbid({
        artist: params.currentSeed.artist,
        signal: params.signal,
      });
      if (artistMbid) {
        this.trackRepo.setArtistMbid(params.currentSeed.artist, artistMbid);
      }
    }

    if (!artistMbid) {
      return { freshMatch: null, cooldownFallback: null, skippedFiltered: 0 };
    }

    let similarArtists;
    try {
      similarArtists = await this.listenBrainzClient.getSimilarArtists({
        artistMbid,
        limit: params.config.similarLimit,
        signal: params.signal,
      });
    } catch {
      return { freshMatch: null, cooldownFallback: null, skippedFiltered: 0 };
    }

    const poolSize =
      params.config.discoveryBias > 0 ? 1 + Math.round(params.config.discoveryBias * 5) : 1;
    const freshPool: Array<{ track: LibraryTrack; score: number; rank: number; source: string }> = [];
    let cooldownFallback: { track: LibraryTrack; score: number; rank: number; source: string } | null = null;
    let skippedFiltered = 0;

    for (let i = 0; i < similarArtists.length; i += 1) {
      const artistCand = similarArtists[i]!;
      const localTracks = this.trackRepo.findTracksByArtist(
        { artistMbid: artistCand.mbid, artistName: artistCand.name },
        params.usedRatingKeys,
        15,
      );

      let bestForArtist: { track: LibraryTrack; score: number; rank: number; source: string } | null = null;

      for (const track of localTracks) {
        const canonical = buildCanonicalTrackKey(track.artist, track.title);
        if (params.usedCanonicalKeys.has(canonical)) continue;
        if (!matchesFilters(track, params.config.filters)) {
          skippedFiltered += 1;
          continue;
        }

        const score = Math.min(
          1,
          artistCand.match * 0.8 + this.computeAnchorAffinity(params.anchorSeed, track) * 0.2,
        );
        const picked = { track, score, rank: i + 1, source: 'ListenBrainz similar-artists' };

        if (this.isArtistOnCooldown(track.artist, params.recentArtists, params.config.artistCooldown)) {
          if (!cooldownFallback || picked.score > cooldownFallback.score) {
            cooldownFallback = picked;
          }
          continue;
        }

        if (!bestForArtist || picked.score > bestForArtist.score) {
          bestForArtist = picked;
        }
      }

      if (bestForArtist) {
        freshPool.push(bestForArtist);
        if (freshPool.length >= poolSize) break;
      }
    }

    const freshMatch = this.selectCandidate(
      freshPool,
      params.config.discoveryBias,
      params.usedArtistCounts,
    );

    return { freshMatch, cooldownFallback, skippedFiltered };
  }

  private tryLocalMetadataTier(params: {
    currentSeed: LibraryTrack;
    anchorSeed: LibraryTrack;
    usedRatingKeys: Set<string>;
    usedCanonicalKeys: Set<string>;
    recentArtists: string[];
    usedArtistCounts: ReadonlyMap<string, number>;
    config: ResolvedChainConfig;
  }): {
    freshMatch: { track: LibraryTrack; score: number; rank: number; source: string } | null;
    cooldownFallback: { track: LibraryTrack; score: number; rank: number; source: string } | null;
    skippedFiltered: number;
  } {
    const hasAnchorTags =
      params.anchorSeed.genres.length > 0 ||
      params.anchorSeed.styles.length > 0 ||
      params.anchorSeed.moods.length > 0 ||
      params.anchorSeed.year !== null;

    const primarySeed = hasAnchorTags ? params.anchorSeed : params.currentSeed;
    const candidateLimit = params.config.filters.active ? 200 : 40;
    const candidates = this.trackRepo.findTracksByMetadataSimilarity(
      primarySeed,
      params.usedRatingKeys,
      candidateLimit,
    );

    if (candidates.length === 0) {
      return { freshMatch: null, cooldownFallback: null, skippedFiltered: 0 };
    }

    const maxScore = candidates[0]!.score || 1;
    const poolSize =
      params.config.discoveryBias > 0 ? 1 + Math.round(params.config.discoveryBias * 7) : 1;
    const freshPool: Array<{ track: LibraryTrack; score: number; rank: number; source: string }> = [];
    let cooldownFallback: { track: LibraryTrack; score: number; rank: number; source: string } | null = null;
    let skippedFiltered = 0;

    for (let i = 0; i < candidates.length; i += 1) {
      const { track, score } = candidates[i]!;
      const canonical = buildCanonicalTrackKey(track.artist, track.title);
      if (params.usedCanonicalKeys.has(canonical)) continue;
      if (!matchesFilters(track, params.config.filters)) {
        skippedFiltered += 1;
        continue;
      }

      const normalizedScore = Math.min(1, Math.max(0, score / maxScore));
      const picked = {
        track,
        score: normalizedScore,
        rank: i + 1,
        source: 'local Plex metadata',
      };

      if (this.isArtistOnCooldown(track.artist, params.recentArtists, params.config.artistCooldown)) {
        if (!cooldownFallback) {
          cooldownFallback = picked;
        }
        continue;
      }

      freshPool.push(picked);
      if (freshPool.length >= poolSize) break;
    }

    const freshMatch = this.selectCandidate(
      freshPool,
      params.config.discoveryBias,
      params.usedArtistCounts,
    );

    return { freshMatch, cooldownFallback, skippedFiltered };
  }

  private toLibraryTrack(track: PlaylistTrack): LibraryTrack {
    const cached = this.trackRepo.getByRatingKey(track.ratingKey);
    if (cached) return cached;
    return {
      ratingKey: track.ratingKey,
      sectionId: '',
      title: track.title,
      artist: track.artist,
      albumArtist: track.artist,
      album: track.album,
      durationMs: track.durationMs,
      trackNumber: null,
      discNumber: null,
      year: null,
      thumb: track.thumb,
      mbid: null,
      artistMbid: null,
      genres: [],
      styles: [],
      moods: [],
      syncedAt: '',
    };
  }

  /**
   * Builds a playlist sequentially by chaining ListenBrainz `similar-recordings` calls:
   * 1. Start with the selected Plex seed track (resolving its MusicBrainz Recording MBID if needed).
   * 2. Fetch ordered similar recordings from ListenBrainz Labs.
   * 3. Walk candidates in order until one matches a track in the local Plex SQLite library
   *    (by MBID first, then normalized artist/title) that is not already in the playlist.
   * 4. Append the matched track to the local SQLite playlist and make it the next seed track.
   * 5. Repeat until `limit` is reached, cancelled, or no further local matches exist.
   */
  async generatePlaylist(params: GeneratePlaylistParams): Promise<GeneratePlaylistResult> {
    const config = this.resolveRunConfig(params);
    const seedTrack = this.trackRepo.getByRatingKey(params.seedRatingKey);
    if (!seedTrack) {
      throw new Error(`Seed track (${params.seedRatingKey}) was not found in the local Plex library.`);
    }

    const targetLimit = Math.floor(Number(params.limit));
    if (!Number.isFinite(targetLimit) || targetLimit < 1 || targetLimit > this.maxLimit) {
      throw new Error(`Playlist limit must be an integer between 1 and ${this.maxLimit}.`);
    }

    const playlistName =
      params.name?.trim() || `${seedTrack.title} — ${seedTrack.artist} Radio`;

    const created = this.playlistRepo.createPlaylist({
      name: playlistName,
      seedRatingKey: seedTrack.ratingKey,
      targetLimit,
      status: 'building',
    });

    const playlistId = created.id;

    // Add seed track as track #1 (position 0)
    const seedEntry = this.playlistRepo.appendTrack(playlistId, {
      ratingKey: seedTrack.ratingKey,
      title: seedTrack.title,
      artist: seedTrack.artist,
      album: seedTrack.album,
      durationMs: seedTrack.durationMs,
      thumb: seedTrack.thumb,
      matchScore: null,
      sourceSeedRatingKey: null,
      candidateRank: null,
    });

    const usedRatingKeys = new Set<string>([seedTrack.ratingKey]);
    const usedCanonicalKeys = new Set<string>([
      buildCanonicalTrackKey(seedTrack.artist, seedTrack.title),
    ]);
    const recentArtists: string[] = [];
    this.pushRecentArtist(recentArtists, seedTrack.artist, config.artistCooldown);

    const usedArtistCounts = new Map<string, number>();
    const seedNormArtist = normalizeExact(seedTrack.artist);
    if (seedNormArtist) usedArtistCounts.set(seedNormArtist, 1);

    params.onEvent?.({
      type: 'started',
      playlistId,
      currentCount: 1,
      targetLimit,
      seedTrack: {
        ratingKey: seedTrack.ratingKey,
        title: seedTrack.title,
        artist: seedTrack.artist,
      },
      addedTrack: seedEntry,
      message: `Started chain from "${seedTrack.title}" by ${seedTrack.artist}`,
    });

    this.logger?.info(
      'playlist-chain',
      `Building "${playlistName}" (target ${targetLimit}, cooldown=${config.artistCooldown}, bias=${config.discoveryBias}) from "${seedTrack.title}" by ${seedTrack.artist} (mbid: ${seedTrack.mbid ?? 'none'})`,
    );

    return this.runChainLoop({
      playlistId,
      anchorSeed: seedTrack,
      initialSeed: seedTrack,
      initialCount: 1,
      targetLimit,
      usedRatingKeys,
      usedCanonicalKeys,
      recentArtists,
      usedArtistCounts,
      config,
      completionStatus: () => 'draft',
      onEvent: params.onEvent,
      signal: params.signal,
    });
  }

  /**
   * Continues ListenBrainz chaining on any existing playlist (draft, synced, modified,
   * dead-ended, cancelled, or imported), preserving deduplication and artist cooldown state.
   */
  async continuePlaylist(params: ContinuePlaylistParams): Promise<GeneratePlaylistResult> {
    const config = this.resolveRunConfig(params);
    const playlist = this.playlistRepo.getPlaylist(params.playlistId);
    if (!playlist) {
      throw new Error(`Playlist #${params.playlistId} not found.`);
    }

    const initialCount = playlist.tracks.length;
    if (initialCount === 0) {
      throw new Error(`Playlist "${playlist.name}" has no tracks to chain from.`);
    }
    if (initialCount >= this.maxLimit) {
      throw new Error(
        `Playlist "${playlist.name}" already has ${initialCount} tracks (maximum is ${this.maxLimit}).`,
      );
    }

    let targetLimit: number;
    if (params.additionalTracks !== undefined) {
      const add = Math.floor(Number(params.additionalTracks));
      if (!Number.isFinite(add) || add < 1) {
        throw new Error('additionalTracks must be an integer of at least 1.');
      }
      targetLimit = initialCount + add;
    } else if (params.targetLimit !== undefined) {
      const limit = Math.floor(Number(params.targetLimit));
      if (!Number.isFinite(limit) || limit <= initialCount) {
        throw new Error(
          `targetLimit must be an integer greater than current track count (${initialCount}).`,
        );
      }
      targetLimit = limit;
    } else {
      throw new Error('Either additionalTracks or targetLimit is required.');
    }

    if (targetLimit > this.maxLimit) {
      throw new Error(
        `Target playlist limit (${targetLimit}) cannot exceed maximum of ${this.maxLimit}.`,
      );
    }

    let initialSeed: LibraryTrack;
    if (params.seedRatingKey) {
      const inPlaylist = playlist.tracks.find((t) => t.ratingKey === params.seedRatingKey);
      if (inPlaylist) {
        initialSeed = this.toLibraryTrack(inPlaylist);
      } else {
        const fromRepo = this.trackRepo.getByRatingKey(params.seedRatingKey);
        if (!fromRepo) {
          throw new Error(
            `Seed track (${params.seedRatingKey}) was not found in the playlist or local Plex library.`,
          );
        }
        initialSeed = fromRepo;
      }
    } else {
      const lastTrack = playlist.tracks[playlist.tracks.length - 1]!;
      initialSeed = this.toLibraryTrack(lastTrack);
    }

    const anchorSeed =
      (playlist.seedRatingKey ? this.trackRepo.getByRatingKey(playlist.seedRatingKey) : null) ??
      initialSeed;

    const usedRatingKeys = new Set<string>();
    const usedCanonicalKeys = new Set<string>();
    const usedArtistCounts = new Map<string, number>();
    for (const track of playlist.tracks) {
      usedRatingKeys.add(track.ratingKey);
      usedCanonicalKeys.add(buildCanonicalTrackKey(track.artist, track.title));
      const normArtist = normalizeExact(track.artist);
      if (normArtist) {
        usedArtistCounts.set(normArtist, (usedArtistCounts.get(normArtist) ?? 0) + 1);
      }
    }

    const recentArtists: string[] = [];
    if (config.artistCooldown > 0) {
      for (const track of playlist.tracks.slice(-config.artistCooldown)) {
        this.pushRecentArtist(recentArtists, track.artist, config.artistCooldown);
      }
    }

    const fallbackSeeds = params.fallbackToEarlierTracks
      ? [...playlist.tracks]
          .reverse()
          .filter((t) => t.ratingKey !== initialSeed.ratingKey)
          .map((t) => this.toLibraryTrack(t))
      : undefined;

    const previousStatus = playlist.status;
    this.playlistRepo.updatePlaylist(playlist.id, {
      status: 'building',
      targetLimit,
      stopReason: null,
    });

    params.onEvent?.({
      type: 'started',
      playlistId: playlist.id,
      currentCount: initialCount,
      targetLimit,
      seedTrack: {
        ratingKey: initialSeed.ratingKey,
        title: initialSeed.title,
        artist: initialSeed.artist,
      },
      message: `Continuing chain from "${initialSeed.title}" by ${initialSeed.artist} (${initialCount}/${targetLimit} tracks)`,
    });

    this.logger?.info(
      'playlist-chain',
      `Continuing "${playlist.name}" (${initialCount} -> ${targetLimit}) from "${initialSeed.title}" by ${initialSeed.artist} (mbid: ${initialSeed.mbid ?? 'none'})`,
    );

    return this.runChainLoop({
      playlistId: playlist.id,
      anchorSeed,
      initialSeed,
      initialCount,
      targetLimit,
      usedRatingKeys,
      usedCanonicalKeys,
      recentArtists,
      usedArtistCounts,
      config,
      fallbackSeeds,
      completionStatus: (addedCount) => {
        if (playlist.plexPlaylistId) {
          if (addedCount > 0) return 'modified';
          return previousStatus === 'synced'
            ? 'synced'
            : previousStatus === 'modified'
              ? 'modified'
              : 'draft';
        }
        return 'draft';
      },
      onEvent: params.onEvent,
      signal: params.signal,
    });
  }

  private async runChainLoop(params: {
    playlistId: number;
    anchorSeed: LibraryTrack;
    initialSeed: LibraryTrack;
    initialCount: number;
    targetLimit: number;
    usedRatingKeys: Set<string>;
    usedCanonicalKeys: Set<string>;
    recentArtists: string[];
    usedArtistCounts: Map<string, number>;
    config: ResolvedChainConfig;
    fallbackSeeds?: LibraryTrack[];
    completionStatus: (addedCount: number) => PlaylistStatus;
    onEvent?: (event: ChainStepEvent) => void;
    signal?: AbortSignal;
  }): Promise<GeneratePlaylistResult> {
    const {
      playlistId,
      anchorSeed,
      usedRatingKeys,
      usedCanonicalKeys,
      recentArtists,
      usedArtistCounts,
      config,
      targetLimit,
    } = params;
    const fallbackSeeds = params.fallbackSeeds ? [...params.fallbackSeeds] : [];

    let currentSeed: LibraryTrack = params.initialSeed;
    let currentCount = params.initialCount;
    let addedCount = 0;
    let hopsPerformed = 0;
    let totalCandidatesChecked = 0;
    let totalSkippedMissing = 0;
    let totalSkippedDuplicate = 0;
    let totalSkippedFiltered = 0;
    let stopReason: ChainStopReason = 'limit_reached';

    try {
      while (currentCount < targetLimit) {
        if (params.signal?.aborted) {
          stopReason = 'cancelled';
          break;
        }

        if (hopsPerformed > 0 && this.requestDelayMs > 0) {
          await sleep(this.requestDelayMs, params.signal);
        }

        hopsPerformed += 1;

        const hadExistingMbid = Boolean(currentSeed.mbid);
        let seedMbid = currentSeed.mbid;
        if (!seedMbid) {
          seedMbid = await this.listenBrainzClient.resolveRecordingMbid({
            artist: currentSeed.artist,
            track: currentSeed.title,
            signal: params.signal,
          });
          if (seedMbid) {
            this.trackRepo.setMbid(currentSeed.ratingKey, seedMbid);
            currentSeed = { ...currentSeed, mbid: seedMbid };
            this.logger?.info(
              'playlist-chain',
              `Resolved MBID ${seedMbid} for "${currentSeed.title}" by ${currentSeed.artist}`,
            );
          }
        }

        let matchedNext: LibraryTrack | null = null;
        let matchedScore = 0;
        let matchedRank = 0;
        let matchSource = 'ListenBrainz';
        let hopChecked = 0;
        let hopSkippedMissing = 0;
        let hopSkippedDuplicate = 0;
        let hopSkippedFiltered = 0;
        let cooldownFallback: {
          track: LibraryTrack;
          score: number;
          rank: number;
          source: string;
        } | null = null;

        // Tier 1a: ListenBrainz session-based similar recordings
        if (seedMbid) {
          let similar = await this.listenBrainzClient.getSimilarTracks({
            mbid: seedMbid,
            limit: config.similarLimit,
            signal: params.signal,
          });

          if (similar.length === 0 && hadExistingMbid) {
            this.logger?.info(
              'playlist-chain',
              `Hop #${hopsPerformed}: 0 similar tracks for stored MBID ${seedMbid}; trying ListenBrainz recording search for "${currentSeed.title}" by ${currentSeed.artist}...`,
            );
            const fallbackMbid = await this.listenBrainzClient.resolveRecordingMbid({
              artist: currentSeed.artist,
              track: currentSeed.title,
              signal: params.signal,
            });
            if (fallbackMbid && fallbackMbid !== seedMbid) {
              const fallbackSimilar = await this.listenBrainzClient.getSimilarTracks({
                mbid: fallbackMbid,
                limit: config.similarLimit,
                signal: params.signal,
              });
              if (fallbackSimilar.length > 0) {
                seedMbid = fallbackMbid;
                this.trackRepo.setMbid(currentSeed.ratingKey, fallbackMbid);
                currentSeed = { ...currentSeed, mbid: fallbackMbid };
                similar = fallbackSimilar;
                this.logger?.info(
                  'playlist-chain',
                  `Fallback MBID ${fallbackMbid} returned ${similar.length} similar tracks.`,
                );
              }
            }
          }

          if (similar.length > 0) {
            const res = this.matchSimilarRecordings(
              similar,
              usedRatingKeys,
              usedCanonicalKeys,
              recentArtists,
              usedArtistCounts,
              config,
            );
            hopChecked += res.checked;
            hopSkippedMissing += res.skippedMissing;
            hopSkippedDuplicate += res.skippedDuplicate;
            hopSkippedFiltered += res.skippedFiltered;
            totalCandidatesChecked += res.checked;
            totalSkippedMissing += res.skippedMissing;
            totalSkippedDuplicate += res.skippedDuplicate;
            totalSkippedFiltered += res.skippedFiltered;

            if (res.freshMatch) {
              matchedNext = res.freshMatch.track;
              matchedScore = res.freshMatch.score;
              matchedRank = res.freshMatch.rank;
              matchSource = 'ListenBrainz similar-recordings';
            } else if (res.cooldownFallback) {
              cooldownFallback = {
                ...res.cooldownFallback,
                source: 'ListenBrainz similar-recordings',
              };
            }
          }
        }

        // Tier 1b: ListenBrainz MLHD historical similar recordings
        if (!matchedNext && seedMbid) {
          try {
            const mlhdSimilar = await this.listenBrainzClient.getMlhdSimilarTracks({
              mbid: seedMbid,
              limit: config.similarLimit,
              signal: params.signal,
            });
            if (mlhdSimilar.length > 0) {
              const res = this.matchSimilarRecordings(
                mlhdSimilar,
                usedRatingKeys,
                usedCanonicalKeys,
                recentArtists,
                usedArtistCounts,
                config,
              );
              hopChecked += res.checked;
              hopSkippedMissing += res.skippedMissing;
              hopSkippedDuplicate += res.skippedDuplicate;
              hopSkippedFiltered += res.skippedFiltered;
              totalCandidatesChecked += res.checked;
              totalSkippedMissing += res.skippedMissing;
              totalSkippedDuplicate += res.skippedDuplicate;
              totalSkippedFiltered += res.skippedFiltered;

              if (res.freshMatch) {
                matchedNext = res.freshMatch.track;
                matchedScore = res.freshMatch.score;
                matchedRank = res.freshMatch.rank;
                matchSource = 'ListenBrainz MLHD';
              } else if (!cooldownFallback && res.cooldownFallback) {
                cooldownFallback = { ...res.cooldownFallback, source: 'ListenBrainz MLHD' };
              }
            }
          } catch {
            // MLHD endpoint unavailable; continue to next tier
          }
        }

        // Tier 2: ListenBrainz similar artists -> local tracks
        if (!matchedNext) {
          const artistTier = await this.trySimilarArtistsTier({
            currentSeed,
            anchorSeed,
            usedRatingKeys,
            usedCanonicalKeys,
            recentArtists,
            usedArtistCounts,
            config,
            signal: params.signal,
          });
          hopSkippedFiltered += artistTier.skippedFiltered;
          totalSkippedFiltered += artistTier.skippedFiltered;
          if (artistTier.freshMatch) {
            matchedNext = artistTier.freshMatch.track;
            matchedScore = artistTier.freshMatch.score;
            matchedRank = artistTier.freshMatch.rank;
            matchSource = artistTier.freshMatch.source;
          } else if (!cooldownFallback && artistTier.cooldownFallback) {
            cooldownFallback = artistTier.cooldownFallback;
          }
        }

        // Tier 3: Local Plex metadata similarity (genres, styles, moods, year)
        if (!matchedNext) {
          const localTier = this.tryLocalMetadataTier({
            currentSeed,
            anchorSeed,
            usedRatingKeys,
            usedCanonicalKeys,
            recentArtists,
            usedArtistCounts,
            config,
          });
          hopSkippedFiltered += localTier.skippedFiltered;
          totalSkippedFiltered += localTier.skippedFiltered;
          if (localTier.freshMatch) {
            matchedNext = localTier.freshMatch.track;
            matchedScore = localTier.freshMatch.score;
            matchedRank = localTier.freshMatch.rank;
            matchSource = localTier.freshMatch.source;
          } else if (!cooldownFallback && localTier.cooldownFallback) {
            cooldownFallback = localTier.cooldownFallback;
          }
        }

        // Fallback: allow cooldown artist if no fresh artist was found across any tier
        if (!matchedNext && cooldownFallback) {
          matchedNext = cooldownFallback.track;
          matchedScore = cooldownFallback.score;
          matchedRank = cooldownFallback.rank;
          matchSource = cooldownFallback.source;
        }

        if (!matchedNext) {
          if (fallbackSeeds.length > 0) {
            const nextFallback = fallbackSeeds.shift()!;
            this.logger?.info(
              'playlist-chain',
              `Hop #${hopsPerformed}: Dead end after "${currentSeed.title}" by ${currentSeed.artist}; falling back to earlier track "${nextFallback.title}" by ${nextFallback.artist}.`,
            );
            currentSeed = nextFallback;
            continue;
          }

          stopReason = 'dead_end';
          this.logger?.warn(
            'playlist-chain',
            `Hop #${hopsPerformed}: Dead end after "${currentSeed.title}" by ${currentSeed.artist} (${hopChecked} checked, ${hopSkippedMissing} missing locally, ${hopSkippedDuplicate} duplicate).`,
          );
          params.onEvent?.({
            type: 'dead_end',
            playlistId,
            currentCount,
            targetLimit,
            seedTrack: {
              ratingKey: currentSeed.ratingKey,
              title: currentSeed.title,
              artist: currentSeed.artist,
            },
            candidatesChecked: hopChecked,
            skippedMissing: hopSkippedMissing,
            skippedDuplicate: hopSkippedDuplicate,
            skippedFiltered: hopSkippedFiltered,
            stopReason: 'dead_end',
            message: `No more matching tracks found after "${currentSeed.title}" (${hopChecked} ListenBrainz candidates checked).`,
          });
          break;
        }

        const addedEntry = this.playlistRepo.appendTrack(playlistId, {
          ratingKey: matchedNext.ratingKey,
          title: matchedNext.title,
          artist: matchedNext.artist,
          album: matchedNext.album,
          durationMs: matchedNext.durationMs,
          thumb: matchedNext.thumb,
          matchScore: matchedScore,
          sourceSeedRatingKey: currentSeed.ratingKey,
          candidateRank: matchedRank,
        });

        usedRatingKeys.add(matchedNext.ratingKey);
        usedCanonicalKeys.add(buildCanonicalTrackKey(matchedNext.artist, matchedNext.title));
        this.pushRecentArtist(recentArtists, matchedNext.artist, config.artistCooldown);
        const addedNormArtist = normalizeExact(matchedNext.artist);
        if (addedNormArtist) {
          usedArtistCounts.set(addedNormArtist, (usedArtistCounts.get(addedNormArtist) ?? 0) + 1);
        }
        currentCount += 1;
        addedCount += 1;

        const previousSeed = currentSeed;
        currentSeed = matchedNext;

        this.logger?.info(
          'playlist-chain',
          `Hop #${hopsPerformed}: Added "${matchedNext.title}" by ${matchedNext.artist} via ${matchSource} (rank #${matchedRank}, skipped ${hopSkippedMissing} missing, ${hopSkippedDuplicate} dup${hopSkippedFiltered > 0 ? `, ${hopSkippedFiltered} filtered` : ''}).`,
        );

        params.onEvent?.({
          type: 'hop',
          playlistId,
          currentCount,
          targetLimit,
          seedTrack: {
            ratingKey: previousSeed.ratingKey,
            title: previousSeed.title,
            artist: previousSeed.artist,
          },
          addedTrack: addedEntry,
          candidatesChecked: hopChecked,
          skippedMissing: hopSkippedMissing,
          skippedDuplicate: hopSkippedDuplicate,
          skippedFiltered: hopSkippedFiltered,
          message: `Added #${currentCount}: "${matchedNext.title}" by ${matchedNext.artist} (${matchSource} #${matchedRank})`,
        });
      }
    } catch (err) {
      if (params.signal?.aborted) {
        stopReason = 'cancelled';
      } else {
        this.playlistRepo.updatePlaylist(playlistId, {
          status: params.completionStatus(addedCount),
          stopReason: 'error',
        });
        const message = err instanceof Error ? err.message : String(err);
        this.logger?.error('playlist-chain', `Playlist build failed: ${message}`, err);
        params.onEvent?.({
          type: 'error',
          playlistId,
          currentCount,
          targetLimit,
          stopReason: 'error',
          message,
        });
        throw err;
      }
    }

    this.playlistRepo.updatePlaylist(playlistId, {
      status: params.completionStatus(addedCount),
      stopReason,
    });

    const finalPlaylist = this.playlistRepo.getPlaylist(playlistId);
    if (!finalPlaylist) {
      throw new Error('Failed to load generated playlist from database.');
    }

    if (stopReason === 'cancelled') {
      params.onEvent?.({
        type: 'cancelled',
        playlistId,
        currentCount,
        targetLimit,
        stopReason,
        message: `Chaining cancelled at ${currentCount} of ${targetLimit} tracks. Draft saved locally.`,
      });
    } else if (stopReason === 'limit_reached') {
      params.onEvent?.({
        type: 'completed',
        playlistId,
        currentCount,
        targetLimit,
        stopReason,
        message: `Playlist complete with ${currentCount} tracks.`,
      });
    }

    return {
      playlist: finalPlaylist,
      stopReason,
      hopsPerformed,
      totalCandidatesChecked,
      totalSkippedMissing,
      totalSkippedDuplicate,
      totalSkippedFiltered,
    };
  }
}
