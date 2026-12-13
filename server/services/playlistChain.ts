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
  SeedChainMode,
  SwapTrackResult,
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
  /** Number of prior tracks to step back through on a dead end (0 disables backtracking) */
  backtrackDepth?: number;
  /** Dynamic defaults provider (e.g. from SettingsRepo) */
  getDefaultControls?: () => {
    artistCooldown?: number;
    discoveryBias?: number;
    similarLimit?: number;
    backtrackDepth?: number;
  };
  /** Optional RNG override for deterministic testing */
  randomFn?: () => number;
  logger?: LogBuffer;
}

export interface GeneratePlaylistParams extends ChainControlOptions {
  seedRatingKey?: string;
  seedRatingKeys?: string[];
  seedMode?: 'blend' | 'bridge';
  limit: number;
  name?: string;
  existingPlaylistId?: number;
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
  backtrackDepth: number;
  filters: NormalizedChainFilters;
}

interface BridgeTargetContext {
  targetTrack: LibraryTrack;
  targetNormArtist: string;
  similarMbids: Set<string>;
  similarCanonicalKeys: Set<string>;
  similarArtists: Set<string>;
  similarArtistMbids: Set<string>;
}

interface BridgeScoringState {
  context: BridgeTargetContext;
  progress: number;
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
  private readonly explicitBacktrackDepth?: number;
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
    this.explicitBacktrackDepth = options.backtrackDepth;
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

    const rawBacktrackDepth =
      overrides.backtrackDepth ??
      this.explicitBacktrackDepth ??
      defaults?.backtrackDepth ??
      0;
    const backtrackDepth = Math.floor(Number(rawBacktrackDepth));
    if (!Number.isFinite(backtrackDepth) || backtrackDepth < 0 || backtrackDepth > 20) {
      throw new Error('backtrackDepth must be an integer between 0 and 20.');
    }

    return {
      artistCooldown,
      discoveryBias,
      similarLimit,
      backtrackDepth,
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
    bridge?: BridgeScoringState,
    minRank = 0,
  ): {
    freshMatch: { track: LibraryTrack; score: number; rank: number } | null;
    cooldownFallback: { track: LibraryTrack; score: number; rank: number } | null;
    checked: number;
    skippedMissing: number;
    skippedDuplicate: number;
    skippedFiltered: number;
    missingCandidates: Array<{
      canonicalKey: string;
      recordingMbid: string | null;
      artist: string;
      title: string;
      score: number | null;
    }>;
  } {
    const basePoolSize = config.discoveryBias > 0 ? 1 + Math.round(config.discoveryBias * 7) : 1;
    const poolSize = bridge ? Math.max(15, basePoolSize) : basePoolSize;
    const freshPool: Array<{ track: LibraryTrack; score: number; rank: number }> = [];
    let cooldownFallback: { track: LibraryTrack; score: number; rank: number } | null = null;
    let checked = 0;
    let skippedMissing = 0;
    let skippedDuplicate = 0;
    let skippedFiltered = 0;
    const missingCandidates: Array<{
      canonicalKey: string;
      recordingMbid: string | null;
      artist: string;
      title: string;
      score: number | null;
    }> = [];

    for (let i = 0; i < similar.length; i += 1) {
      if (minRank > 0 && i + 1 <= minRank) {
        continue;
      }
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
          if (candidate.artist.trim() && candidate.name.trim()) {
            missingCandidates.push({
              canonicalKey: candidateCanonical,
              recordingMbid: candidate.mbid ? candidate.mbid.toLowerCase() : null,
              artist: candidate.artist.trim(),
              title: candidate.name.trim(),
              score: Number.isFinite(candidate.match) ? candidate.match : null,
            });
          }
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

      const effectiveScore = bridge
        ? this.scoreBridgeCandidate(localMatch, candidate.match, bridge.progress, bridge.context)
        : candidate.match;
      const picked = { track: localMatch, score: effectiveScore, rank: i + 1 };
      if (this.isArtistOnCooldown(localMatch.artist, recentArtists, config.artistCooldown)) {
        if (!cooldownFallback || (bridge && picked.score > cooldownFallback.score)) {
          cooldownFallback = picked;
        }
        continue;
      }

      freshPool.push(picked);
      if (freshPool.length >= poolSize) {
        break;
      }
    }

    if (bridge && freshPool.length > 1) {
      freshPool.sort((a, b) => b.score - a.score);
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
      missingCandidates,
    };
  }

  private async buildBridgeContext(
    targetTrack: LibraryTrack,
    similarLimit: number,
    signal?: AbortSignal,
  ): Promise<BridgeTargetContext> {
    let resolvedTarget = targetTrack;
    const similarMbids = new Set<string>();
    const similarCanonicalKeys = new Set<string>();
    const similarArtists = new Set<string>();
    const similarArtistMbids = new Set<string>();

    try {
      let mbid = resolvedTarget.mbid;
      if (!mbid) {
        mbid = await this.listenBrainzClient.resolveRecordingMbid({
          artist: resolvedTarget.artist,
          track: resolvedTarget.title,
          signal,
        });
        if (mbid) {
          this.trackRepo.setMbid(resolvedTarget.ratingKey, mbid);
          resolvedTarget = { ...resolvedTarget, mbid };
        }
      }

      if (mbid) {
        let targetSimilar = await this.listenBrainzClient.getSimilarTracks({
          mbid,
          limit: similarLimit,
          signal,
        });
        if (targetSimilar.length === 0) {
          targetSimilar = await this.listenBrainzClient
            .getMlhdSimilarTracks({ mbid, limit: similarLimit, signal })
            .catch(() => []);
        }
        for (const item of targetSimilar) {
          if (item.mbid) similarMbids.add(item.mbid);
          similarCanonicalKeys.add(buildCanonicalTrackKey(item.artist, item.name));
          const normArtist = normalizeExact(item.artist);
          if (normArtist) similarArtists.add(normArtist);
        }
      }
    } catch {
      // Ignore bridge target recording lookup failures and rely on artist/metadata affinity
    }

    try {
      let artistMbid = resolvedTarget.artistMbid;
      if (!artistMbid) {
        artistMbid = await this.listenBrainzClient.resolveArtistMbid({
          artist: resolvedTarget.artist,
          signal,
        });
        if (artistMbid) {
          this.trackRepo.setArtistMbid(resolvedTarget.artist, artistMbid);
          resolvedTarget = { ...resolvedTarget, artistMbid };
        }
      }
      if (artistMbid) {
        const artistSims = await this.listenBrainzClient.getSimilarArtists({
          artistMbid,
          limit: similarLimit,
          signal,
        });
        for (const a of artistSims) {
          if (a.mbid) similarArtistMbids.add(a.mbid);
          const norm = normalizeExact(a.name);
          if (norm) similarArtists.add(norm);
        }
      }
    } catch {
      // Ignore bridge target artist lookup failures
    }

    return {
      targetTrack: resolvedTarget,
      targetNormArtist: normalizeExact(resolvedTarget.artist),
      similarMbids,
      similarCanonicalKeys,
      similarArtists,
      similarArtistMbids,
    };
  }

  private scoreBridgeCandidate(
    track: LibraryTrack,
    baseScore: number,
    progress: number,
    bridge: BridgeTargetContext,
  ): number {
    let bridgeBonus = 0;
    const canonical = buildCanonicalTrackKey(track.artist, track.title);
    if ((track.mbid && bridge.similarMbids.has(track.mbid)) || bridge.similarCanonicalKeys.has(canonical)) {
      bridgeBonus += 0.5;
    }

    const normArtist = normalizeExact(track.artist);
    if (normArtist && normArtist === bridge.targetNormArtist) {
      bridgeBonus += 0.35;
    } else if (
      (track.artistMbid && bridge.similarArtistMbids.has(track.artistMbid)) ||
      (normArtist && bridge.similarArtists.has(normArtist))
    ) {
      bridgeBonus += 0.25;
    }

    bridgeBonus += this.computeAnchorAffinity(bridge.targetTrack, track);
    const clampedBonus = Math.min(1, bridgeBonus);
    const t = Math.min(1, Math.max(0, progress));
    return Math.min(1, baseScore * (1 - 0.35 * t) + clampedBonus * (0.4 + 0.6 * t));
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
    bridge?: BridgeScoringState;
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

    const basePoolSize =
      params.config.discoveryBias > 0 ? 1 + Math.round(params.config.discoveryBias * 5) : 1;
    const poolSize = params.bridge ? Math.max(12, basePoolSize) : basePoolSize;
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

        const baseScore = Math.min(
          1,
          artistCand.match * 0.8 + this.computeAnchorAffinity(params.anchorSeed, track) * 0.2,
        );
        const score = params.bridge
          ? this.scoreBridgeCandidate(
              track,
              baseScore,
              params.bridge.progress,
              params.bridge.context,
            )
          : baseScore;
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

    if (params.bridge && freshPool.length > 1) {
      freshPool.sort((a, b) => b.score - a.score);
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
    bridge?: BridgeScoringState;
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
    const basePoolSize =
      params.config.discoveryBias > 0 ? 1 + Math.round(params.config.discoveryBias * 7) : 1;
    const poolSize = params.bridge ? Math.max(15, basePoolSize) : basePoolSize;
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
      const finalScore = params.bridge
        ? this.scoreBridgeCandidate(
            track,
            normalizedScore,
            params.bridge.progress,
            params.bridge.context,
          )
        : normalizedScore;
      const picked = {
        track,
        score: finalScore,
        rank: i + 1,
        source: 'local Plex metadata',
      };

      if (this.isArtistOnCooldown(track.artist, params.recentArtists, params.config.artistCooldown)) {
        if (!cooldownFallback || (params.bridge && picked.score > cooldownFallback.score)) {
          cooldownFallback = picked;
        }
        continue;
      }

      freshPool.push(picked);
      if (freshPool.length >= poolSize) break;
    }

    if (params.bridge && freshPool.length > 1) {
      freshPool.sort((a, b) => b.score - a.score);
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

    const rawKeys =
      params.seedRatingKeys && params.seedRatingKeys.length > 0
        ? params.seedRatingKeys
        : params.seedRatingKey
          ? [params.seedRatingKey]
          : [];
    const uniqueSeedKeys = Array.from(
      new Set(rawKeys.map((k) => k.trim()).filter(Boolean)),
    );
    if (uniqueSeedKeys.length === 0) {
      throw new Error('At least one seed track ratingKey is required.');
    }

    const seedTracks: LibraryTrack[] = [];
    for (const key of uniqueSeedKeys) {
      const found = this.trackRepo.getByRatingKey(key);
      if (!found) {
        throw new Error(`Seed track (${key}) was not found in the local Plex library.`);
      }
      seedTracks.push(found);
    }

    const targetLimit = Math.floor(Number(params.limit));
    if (!Number.isFinite(targetLimit) || targetLimit < 1 || targetLimit > this.maxLimit) {
      throw new Error(`Playlist limit must be an integer between 1 and ${this.maxLimit}.`);
    }
    if (targetLimit < seedTracks.length) {
      throw new Error(
        `Playlist limit (${targetLimit}) must be at least the number of seed tracks (${seedTracks.length}).`,
      );
    }

    const seedMode: SeedChainMode =
      seedTracks.length === 1
        ? 'single'
        : params.seedMode === 'bridge'
          ? 'bridge'
          : 'blend';

    const primarySeed = seedTracks[0]!;
    const targetBridgeSeed = seedMode === 'bridge' ? seedTracks[seedTracks.length - 1]! : null;

    const playlistName =
      params.name?.trim() ||
      (seedMode === 'bridge' && targetBridgeSeed
        ? `${primarySeed.title} → ${targetBridgeSeed.title} Bridge`
        : seedMode === 'blend'
          ? seedTracks.length === 2
            ? `${primarySeed.title} × ${seedTracks[1]!.title} Blend`
            : `${primarySeed.title} + ${seedTracks.length - 1} more Blend`
          : `${primarySeed.title} — ${primarySeed.artist} Radio`);

    let playlistId: number;
    let hadPlexSync = false;
    if (params.existingPlaylistId !== undefined) {
      const reset = this.playlistRepo.resetPlaylistForRegeneration(params.existingPlaylistId);
      if (!reset) {
        throw new Error(`Playlist #${params.existingPlaylistId} not found.`);
      }
      playlistId = reset.id;
      hadPlexSync = Boolean(reset.plexPlaylistId);
    } else {
      const created = this.playlistRepo.createPlaylist({
        name: playlistName,
        seedRatingKey: primarySeed.ratingKey,
        seedRatingKeys: seedTracks.map((t) => t.ratingKey),
        seedMode,
        targetLimit,
        status: 'building',
      });
      playlistId = created.id;
    }

    const usedRatingKeys = new Set<string>();
    const usedCanonicalKeys = new Set<string>();
    const recentArtists: string[] = [];
    const usedArtistCounts = new Map<string, number>();

    const initialSeedsToAppend = seedMode === 'bridge' ? [primarySeed] : seedTracks;
    let firstSeedEntry: PlaylistTrack | undefined;

    for (const seed of initialSeedsToAppend) {
      const entry = this.playlistRepo.appendTrack(playlistId, {
        ratingKey: seed.ratingKey,
        title: seed.title,
        artist: seed.artist,
        album: seed.album,
        durationMs: seed.durationMs,
        thumb: seed.thumb,
        matchScore: null,
        sourceSeedRatingKey: null,
        candidateRank: null,
      });
      if (!firstSeedEntry) firstSeedEntry = entry;

      usedRatingKeys.add(seed.ratingKey);
      usedCanonicalKeys.add(buildCanonicalTrackKey(seed.artist, seed.title));
      this.pushRecentArtist(recentArtists, seed.artist, config.artistCooldown);
      const normArtist = normalizeExact(seed.artist);
      if (normArtist) {
        usedArtistCounts.set(normArtist, (usedArtistCounts.get(normArtist) ?? 0) + 1);
      }
    }

    let bridgeContext: BridgeTargetContext | undefined;
    if (seedMode === 'bridge' && targetBridgeSeed) {
      // Reserve destination seed so intermediate hops do not pick it early
      usedRatingKeys.add(targetBridgeSeed.ratingKey);
      usedCanonicalKeys.add(buildCanonicalTrackKey(targetBridgeSeed.artist, targetBridgeSeed.title));
      bridgeContext = await this.buildBridgeContext(
        targetBridgeSeed,
        config.similarLimit,
        params.signal,
      );
    }

    const initialCount = initialSeedsToAppend.length;
    const loopTargetLimit =
      seedMode === 'bridge' && targetBridgeSeed ? Math.max(initialCount, targetLimit - 1) : targetLimit;

    params.onEvent?.({
      type: 'started',
      playlistId,
      currentCount: initialCount,
      targetLimit,
      seedTrack: {
        ratingKey: primarySeed.ratingKey,
        title: primarySeed.title,
        artist: primarySeed.artist,
      },
      addedTrack: firstSeedEntry,
      message:
        seedMode === 'bridge' && targetBridgeSeed
          ? `Started bridge from "${primarySeed.title}" toward "${targetBridgeSeed.title}"`
          : seedMode === 'blend'
            ? `Started multi-seed blend across ${seedTracks.length} seeds`
            : `Started chain from "${primarySeed.title}" by ${primarySeed.artist}`,
    });

    this.logger?.info(
      'playlist-chain',
      `Building "${playlistName}" (mode=${seedMode}, target ${targetLimit}, cooldown=${config.artistCooldown}, bias=${config.discoveryBias}) from ${seedTracks.map((t) => `"${t.title}"`).join(', ')}`,
    );

    const seedCursors =
      seedMode === 'blend'
        ? seedTracks.map((s) => ({
            anchor: s,
            current: s,
            exhausted: false,
            history: [s],
            exhaustedSeeds: new Set<string>(),
            consecutiveBacktracks: 0,
          }))
        : [
            {
              anchor: primarySeed,
              current: primarySeed,
              exhausted: false,
              history: [primarySeed],
              exhaustedSeeds: new Set<string>(),
              consecutiveBacktracks: 0,
            },
          ];

    return this.runChainLoop({
      playlistId,
      seedCursors,
      initialCount,
      loopTargetLimit,
      targetLimit,
      usedRatingKeys,
      usedCanonicalKeys,
      recentArtists,
      usedArtistCounts,
      config,
      effectiveBacktrackDepth: config.backtrackDepth,
      bridgeContext,
      bridgeTargetSeed: targetBridgeSeed ?? undefined,
      completionStatus: () => (hadPlexSync ? 'modified' : 'draft'),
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

    const effectiveBacktrackDepth =
      params.backtrackDepth !== undefined
        ? config.backtrackDepth
        : params.fallbackToEarlierTracks
          ? playlist.tracks.length
          : config.backtrackDepth;

    const history = playlist.tracks.map((t) => this.toLibraryTrack(t));
    if (!history.some((t) => t.ratingKey === initialSeed.ratingKey)) {
      history.push(initialSeed);
    }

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
      seedCursors: [
        {
          anchor: anchorSeed,
          current: initialSeed,
          exhausted: false,
          history,
          exhaustedSeeds: new Set<string>(),
          consecutiveBacktracks: 0,
        },
      ],
      initialCount,
      loopTargetLimit: targetLimit,
      targetLimit,
      usedRatingKeys,
      usedCanonicalKeys,
      recentArtists,
      usedArtistCounts,
      config,
      effectiveBacktrackDepth,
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

  private async findCandidateForSeed(params: {
    currentSeed: LibraryTrack;
    anchorSeed: LibraryTrack;
    usedRatingKeys: Set<string>;
    usedCanonicalKeys: Set<string>;
    recentArtists: string[];
    usedArtistCounts: ReadonlyMap<string, number>;
    config: ResolvedChainConfig;
    bridgeScoring?: BridgeScoringState;
    minRank?: number;
    hopLabel?: string;
    signal?: AbortSignal;
  }): Promise<{
    currentSeed: LibraryTrack;
    matchedNext: LibraryTrack | null;
    matchedScore: number;
    matchedRank: number;
    matchSource: string;
    hopChecked: number;
    hopSkippedMissing: number;
    hopSkippedDuplicate: number;
    hopSkippedFiltered: number;
    hopMissingCandidates: Array<{
      canonicalKey: string;
      recordingMbid: string | null;
      artist: string;
      title: string;
      score: number | null;
    }>;
  }> {
    let currentSeed = params.currentSeed;
    const {
      anchorSeed,
      usedRatingKeys,
      usedCanonicalKeys,
      recentArtists,
      usedArtistCounts,
      config,
      bridgeScoring,
      minRank = 0,
      hopLabel = 'Swap',
      signal,
    } = params;

    const hadExistingMbid = Boolean(currentSeed.mbid);
    let seedMbid = currentSeed.mbid;
    if (!seedMbid) {
      seedMbid = await this.listenBrainzClient.resolveRecordingMbid({
        artist: currentSeed.artist,
        track: currentSeed.title,
        signal,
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
    const hopMissingCandidates: Array<{
      canonicalKey: string;
      recordingMbid: string | null;
      artist: string;
      title: string;
      score: number | null;
    }> = [];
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
        signal,
      });

      if (similar.length === 0 && hadExistingMbid) {
        this.logger?.info(
          'playlist-chain',
          `${hopLabel}: 0 similar tracks for stored MBID ${seedMbid}; trying ListenBrainz recording search for "${currentSeed.title}" by ${currentSeed.artist}...`,
        );
        const fallbackMbid = await this.listenBrainzClient.resolveRecordingMbid({
          artist: currentSeed.artist,
          track: currentSeed.title,
          signal,
        });
        if (fallbackMbid && fallbackMbid !== seedMbid) {
          const fallbackSimilar = await this.listenBrainzClient.getSimilarTracks({
            mbid: fallbackMbid,
            limit: config.similarLimit,
            signal,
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
          bridgeScoring,
          minRank,
        );
        hopChecked += res.checked;
        hopSkippedMissing += res.skippedMissing;
        hopSkippedDuplicate += res.skippedDuplicate;
        hopSkippedFiltered += res.skippedFiltered;
        hopMissingCandidates.push(...res.missingCandidates);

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
          signal,
        });
        if (mlhdSimilar.length > 0) {
          const res = this.matchSimilarRecordings(
            mlhdSimilar,
            usedRatingKeys,
            usedCanonicalKeys,
            recentArtists,
            usedArtistCounts,
            config,
            bridgeScoring,
            minRank,
          );
          hopChecked += res.checked;
          hopSkippedMissing += res.skippedMissing;
          hopSkippedDuplicate += res.skippedDuplicate;
          hopSkippedFiltered += res.skippedFiltered;
          hopMissingCandidates.push(...res.missingCandidates);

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
        bridge: bridgeScoring,
        signal,
      });
      hopSkippedFiltered += artistTier.skippedFiltered;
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
        bridge: bridgeScoring,
      });
      hopSkippedFiltered += localTier.skippedFiltered;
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

    return {
      currentSeed,
      matchedNext,
      matchedScore,
      matchedRank,
      matchSource,
      hopChecked,
      hopSkippedMissing,
      hopSkippedDuplicate,
      hopSkippedFiltered,
      hopMissingCandidates,
    };
  }

  /**
   * Replaces a chained track in-place using the next-best unused ListenBrainz candidate
   * from its original source seed (skipping candidates at or above candidateRank).
   */
  async swapTrack(
    params: {
      playlistId: number;
      trackId: number;
      signal?: AbortSignal;
    } & ChainControlOptions,
  ): Promise<SwapTrackResult> {
    const config = this.resolveRunConfig({
      ...params,
      discoveryBias: params.discoveryBias ?? 0,
    });

    const playlist = this.playlistRepo.getPlaylist(params.playlistId);
    if (!playlist) {
      throw new Error(`Playlist #${params.playlistId} not found.`);
    }

    const targetIndex = playlist.tracks.findIndex((t) => t.id === params.trackId);
    if (targetIndex === -1) {
      throw new Error(`Track #${params.trackId} was not found in playlist #${params.playlistId}.`);
    }

    const targetTrack = playlist.tracks[targetIndex]!;
    if (!targetTrack.sourceSeedRatingKey) {
      throw new Error(
        `Track "${targetTrack.title}" does not have a source seed and cannot be swapped.`,
      );
    }

    const sourceSeed = this.trackRepo.getByRatingKey(targetTrack.sourceSeedRatingKey);
    if (!sourceSeed) {
      throw new Error(
        `Source seed track (${targetTrack.sourceSeedRatingKey}) was not found in the local Plex library.`,
      );
    }

    const anchorSeed =
      (playlist.seedRatingKey ? this.trackRepo.getByRatingKey(playlist.seedRatingKey) : null) ??
      sourceSeed;

    const usedRatingKeys = new Set<string>();
    const usedCanonicalKeys = new Set<string>();
    const usedArtistCounts = new Map<string, number>();

    for (const track of playlist.tracks) {
      usedRatingKeys.add(track.ratingKey);
      usedCanonicalKeys.add(buildCanonicalTrackKey(track.artist, track.title));
      if (track.id !== targetTrack.id) {
        const normArtist = normalizeExact(track.artist);
        if (normArtist) {
          usedArtistCounts.set(normArtist, (usedArtistCounts.get(normArtist) ?? 0) + 1);
        }
      }
    }

    const recentArtists: string[] = [];
    if (config.artistCooldown > 0) {
      const start = Math.max(0, targetIndex - config.artistCooldown);
      for (let i = start; i < targetIndex; i += 1) {
        this.pushRecentArtist(recentArtists, playlist.tracks[i]!.artist, config.artistCooldown);
      }
      if (targetIndex + 1 < playlist.tracks.length) {
        this.pushRecentArtist(
          recentArtists,
          playlist.tracks[targetIndex + 1]!.artist,
          config.artistCooldown,
        );
      }
    }

    const candidate = await this.findCandidateForSeed({
      currentSeed: sourceSeed,
      anchorSeed,
      usedRatingKeys,
      usedCanonicalKeys,
      recentArtists,
      usedArtistCounts,
      config,
      minRank: targetTrack.candidateRank ?? 0,
      hopLabel: `Swap "${targetTrack.title}"`,
      signal: params.signal,
    });

    if (!candidate.matchedNext) {
      throw new Error(
        `No alternative unused candidates found for "${targetTrack.title}" from "${sourceSeed.title}".`,
      );
    }

    const updatedPlaylist = this.playlistRepo.replaceTrack(
      playlist.id,
      targetTrack.id,
      {
        ratingKey: candidate.matchedNext.ratingKey,
        title: candidate.matchedNext.title,
        artist: candidate.matchedNext.artist,
        album: candidate.matchedNext.album,
        durationMs: candidate.matchedNext.durationMs,
        thumb: candidate.matchedNext.thumb,
        matchScore: candidate.matchedScore,
        sourceSeedRatingKey: sourceSeed.ratingKey,
        candidateRank: candidate.matchedRank,
      },
      true,
    );

    if (!updatedPlaylist) {
      throw new Error(`Failed to update track #${targetTrack.id} in playlist #${playlist.id}.`);
    }

    const swappedTrack = updatedPlaylist.tracks.find((t) => t.id === targetTrack.id);
    if (!swappedTrack) {
      throw new Error(`Swapped track #${targetTrack.id} missing after update.`);
    }

    this.logger?.info(
      'playlist-chain',
      `Swapped "${targetTrack.title}" by ${targetTrack.artist} -> "${swappedTrack.title}" by ${swappedTrack.artist} via ${candidate.matchSource} (rank #${candidate.matchedRank}).`,
    );

    return {
      playlist: updatedPlaylist,
      previousTrack: targetTrack,
      swappedTrack,
    };
  }

  private async runChainLoop(params: {
    playlistId: number;
    seedCursors: Array<{
      anchor: LibraryTrack;
      current: LibraryTrack;
      exhausted: boolean;
      history: LibraryTrack[];
      exhaustedSeeds: Set<string>;
      consecutiveBacktracks: number;
    }>;
    initialCount: number;
    loopTargetLimit: number;
    targetLimit: number;
    usedRatingKeys: Set<string>;
    usedCanonicalKeys: Set<string>;
    recentArtists: string[];
    usedArtistCounts: Map<string, number>;
    config: ResolvedChainConfig;
    effectiveBacktrackDepth: number;
    bridgeContext?: BridgeTargetContext;
    bridgeTargetSeed?: LibraryTrack;
    fallbackSeeds?: LibraryTrack[];
    completionStatus: (addedCount: number) => PlaylistStatus;
    onEvent?: (event: ChainStepEvent) => void;
    signal?: AbortSignal;
  }): Promise<GeneratePlaylistResult> {
    const {
      playlistId,
      seedCursors,
      usedRatingKeys,
      usedCanonicalKeys,
      recentArtists,
      usedArtistCounts,
      config,
      effectiveBacktrackDepth,
      loopTargetLimit,
      targetLimit,
      bridgeContext,
      bridgeTargetSeed,
    } = params;
    const fallbackSeeds = params.fallbackSeeds ? [...params.fallbackSeeds] : [];

    let cursorIdx = 0;
    let currentCount = params.initialCount;
    let addedCount = 0;
    let hopsPerformed = 0;
    let totalCandidatesChecked = 0;
    let totalSkippedMissing = 0;
    let totalSkippedDuplicate = 0;
    let totalSkippedFiltered = 0;
    let stopReason: ChainStopReason = 'limit_reached';

    const pickActiveCursor = (): {
      cursor: (typeof seedCursors)[number];
      index: number;
    } | null => {
      for (let offset = 0; offset < seedCursors.length; offset += 1) {
        const idx = (cursorIdx + offset) % seedCursors.length;
        const candidate = seedCursors[idx]!;
        if (!candidate.exhausted) {
          return { cursor: candidate, index: idx };
        }
      }
      return null;
    };

    try {
      while (currentCount < loopTargetLimit) {
        if (params.signal?.aborted) {
          stopReason = 'cancelled';
          break;
        }

        const active = pickActiveCursor();
        if (!active) {
          stopReason = 'dead_end';
          break;
        }
        const activeCursor = active.cursor;
        cursorIdx = active.index;
        let currentSeed = activeCursor.current;
        const anchorSeed = activeCursor.anchor;

        if (hopsPerformed > 0 && this.requestDelayMs > 0) {
          await sleep(this.requestDelayMs, params.signal);
        }

        hopsPerformed += 1;

        const bridgeScoring: BridgeScoringState | undefined = bridgeContext
          ? {
              context: bridgeContext,
              progress: Math.min(1, Math.max(0, currentCount / Math.max(1, targetLimit - 1))),
            }
          : undefined;

        const hopResult = await this.findCandidateForSeed({
          currentSeed,
          anchorSeed,
          usedRatingKeys,
          usedCanonicalKeys,
          recentArtists,
          usedArtistCounts,
          config,
          bridgeScoring,
          hopLabel: `Hop #${hopsPerformed}`,
          signal: params.signal,
        });

        currentSeed = hopResult.currentSeed;
        const {
          matchedNext,
          matchedScore,
          matchedRank,
          matchSource,
          hopChecked,
          hopSkippedMissing,
          hopSkippedDuplicate,
          hopSkippedFiltered,
        } = hopResult;
        totalCandidatesChecked += hopChecked;
        totalSkippedMissing += hopSkippedMissing;
        totalSkippedDuplicate += hopSkippedDuplicate;
        totalSkippedFiltered += hopSkippedFiltered;
        if (hopResult.hopMissingCandidates.length > 0) {
          this.playlistRepo.recordMissingTracks(playlistId, hopResult.hopMissingCandidates);
        }

        if (!matchedNext) {
          activeCursor.exhaustedSeeds.add(currentSeed.ratingKey);

          let backtrackedTo: LibraryTrack | null = null;
          if (activeCursor.consecutiveBacktracks < effectiveBacktrackDepth) {
            for (let i = activeCursor.history.length - 1; i >= 0; i -= 1) {
              const candidateTrack = activeCursor.history[i]!;
              if (!activeCursor.exhaustedSeeds.has(candidateTrack.ratingKey)) {
                backtrackedTo = candidateTrack;
                break;
              }
            }
          }

          if (backtrackedTo) {
            activeCursor.consecutiveBacktracks += 1;
            activeCursor.current = backtrackedTo;
            this.logger?.info(
              'playlist-chain',
              `Hop #${hopsPerformed}: Dead end after "${currentSeed.title}" by ${currentSeed.artist}; backtracking (step ${activeCursor.consecutiveBacktracks}/${effectiveBacktrackDepth}) to "${backtrackedTo.title}" by ${backtrackedTo.artist}.`,
            );
            continue;
          }

          if (fallbackSeeds.length > 0) {
            const nextFallback = fallbackSeeds.shift()!;
            this.logger?.info(
              'playlist-chain',
              `Hop #${hopsPerformed}: Dead end after "${currentSeed.title}" by ${currentSeed.artist}; falling back to earlier track "${nextFallback.title}" by ${nextFallback.artist}.`,
            );
            activeCursor.current = nextFallback;
            continue;
          }

          if (seedCursors.length > 1) {
            activeCursor.exhausted = true;
            this.logger?.info(
              'playlist-chain',
              `Hop #${hopsPerformed}: Seed stream "${currentSeed.title}" by ${currentSeed.artist} reached a dead end; continuing with remaining seeds.`,
            );
            cursorIdx = (cursorIdx + 1) % seedCursors.length;
            if (seedCursors.some((c) => !c.exhausted)) {
              continue;
            }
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
        activeCursor.consecutiveBacktracks = 0;
        activeCursor.history.push(matchedNext);
        activeCursor.current = matchedNext;
        cursorIdx = (cursorIdx + 1) % seedCursors.length;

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

      if (bridgeTargetSeed && stopReason !== 'cancelled') {
        const destEntry = this.playlistRepo.appendTrack(playlistId, {
          ratingKey: bridgeTargetSeed.ratingKey,
          title: bridgeTargetSeed.title,
          artist: bridgeTargetSeed.artist,
          album: bridgeTargetSeed.album,
          durationMs: bridgeTargetSeed.durationMs,
          thumb: bridgeTargetSeed.thumb,
          matchScore: null,
          sourceSeedRatingKey: null,
          candidateRank: null,
        });
        currentCount += 1;
        addedCount += 1;
        params.onEvent?.({
          type: 'hop',
          playlistId,
          currentCount,
          targetLimit,
          addedTrack: destEntry,
          message: `Arrived at destination seed #${currentCount}: "${bridgeTargetSeed.title}" by ${bridgeTargetSeed.artist}`,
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
