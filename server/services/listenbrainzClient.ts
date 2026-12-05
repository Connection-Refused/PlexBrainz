import type { FetchLike } from './plexClient.js';
import {
  cleanTrackTitleForQuery,
  normalizeExact,
  normalizeLooseArtist,
  normalizeLooseTitle,
} from './normalize.js';

const LISTENBRAINZ_LABS_BASE = 'https://labs.api.listenbrainz.org';
const MUSICBRAINZ_WS_BASE = 'https://musicbrainz.org/ws/2';
export const DEFAULT_SIMILAR_RECORDINGS_ALGORITHM =
  'session_based_days_7500_session_300_contribution_5_threshold_15_limit_50_skip_30_top_n_listeners_1000';
export const DEFAULT_MLHD_SIMILAR_RECORDINGS_ALGORITHM =
  'session_based_mlhd_session_300_contribution_5_threshold_15_limit_50_skip_30';
export const DEFAULT_SIMILAR_ARTISTS_ALGORITHM =
  'session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30';

export interface ListenBrainzSimilarTrack {
  name: string;
  artist: string;
  match: number;
  score: number;
  mbid: string;
  releaseName?: string;
}

export interface ListenBrainzSimilarArtist {
  name: string;
  mbid: string;
  score: number;
  match: number;
}

export class ListenBrainzClientError extends Error {
  public readonly statusCode?: number;
  public readonly retryable: boolean;

  constructor(message: string, statusCode?: number, retryable = false) {
    super(message);
    this.name = 'ListenBrainzClientError';
    this.statusCode = statusCode;
    this.retryable = retryable;
  }
}

interface RecordingSearchRaw {
  recording_name?: string;
  recording_mbid?: string;
  release_name?: string;
  release_mbid?: string;
  artist_credit_name?: string;
}

interface SimilarRecordingRaw {
  recording_mbid?: string;
  recording_name?: string;
  artist_credit_name?: string;
  release_name?: string;
  score?: number | string;
}

interface SimilarArtistRaw {
  artist_mbid?: string;
  name?: string;
  score?: number | string;
}

interface MusicBrainzArtistSearchRaw {
  artists?: Array<{
    id?: string;
    name?: string;
    score?: number;
  }>;
}

export interface ListenBrainzClientOptions {
  fetchFn?: FetchLike;
  baseUrl?: string;
  musicBrainzBaseUrl?: string;
  algorithm?: string;
  mlhdAlgorithm?: string;
  similarArtistsAlgorithm?: string;
  maxRetries?: number;
  retryBaseDelayMs?: number;
}

async function delay(ms: number, signal?: AbortSignal): Promise<void> {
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

function scoreRecordingCandidate(
  candidate: RecordingSearchRaw,
  targetArtist: string,
  targetTitle: string,
): number {
  const candArtist = candidate.artist_credit_name?.trim() ?? '';
  const candTitle = candidate.recording_name?.trim() ?? '';
  if (!candArtist || !candTitle || !candidate.recording_mbid?.trim()) {
    return -1;
  }

  const exactTargetArtist = normalizeExact(targetArtist);
  const exactTargetTitle = normalizeExact(targetTitle);
  const looseTargetArtist = normalizeLooseArtist(targetArtist);
  const looseTargetTitle = normalizeLooseTitle(targetTitle);

  const exactCandArtist = normalizeExact(candArtist);
  const exactCandTitle = normalizeExact(candTitle);
  const looseCandArtist = normalizeLooseArtist(candArtist);
  const looseCandTitle = normalizeLooseTitle(candTitle);

  if (exactCandArtist === exactTargetArtist && exactCandTitle === exactTargetTitle) {
    return 100;
  }
  if (looseCandArtist === looseTargetArtist && looseCandTitle === looseTargetTitle) {
    return 80;
  }
  if (
    (looseCandArtist === looseTargetArtist ||
      looseCandArtist.includes(looseTargetArtist) ||
      looseTargetArtist.includes(looseCandArtist)) &&
    (looseCandTitle === looseTargetTitle ||
      looseCandTitle.includes(looseTargetTitle) ||
      looseTargetTitle.includes(looseCandTitle))
  ) {
    return 60;
  }
  return 0;
}

export class ListenBrainzClient {
  private readonly fetchFn: FetchLike;
  private readonly baseUrl: string;
  private readonly musicBrainzBaseUrl: string;
  private readonly algorithm: string;
  private readonly mlhdAlgorithm: string;
  private readonly similarArtistsAlgorithm: string;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;

  constructor(options: ListenBrainzClientOptions = {}) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.baseUrl = (options.baseUrl ?? LISTENBRAINZ_LABS_BASE).replace(/\/+$/, '');
    this.musicBrainzBaseUrl = (options.musicBrainzBaseUrl ?? MUSICBRAINZ_WS_BASE).replace(/\/+$/, '');
    this.algorithm = options.algorithm ?? DEFAULT_SIMILAR_RECORDINGS_ALGORITHM;
    this.mlhdAlgorithm = options.mlhdAlgorithm ?? DEFAULT_MLHD_SIMILAR_RECORDINGS_ALGORITHM;
    this.similarArtistsAlgorithm =
      options.similarArtistsAlgorithm ?? DEFAULT_SIMILAR_ARTISTS_ALGORITHM;
    this.maxRetries = options.maxRetries ?? 2;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 400;
  }

  private async postLabsJson<T>(
    endpointPath: string,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<T[]> {
    const url = `${this.baseUrl}${endpointPath}`;
    let attempt = 0;

    while (true) {
      attempt += 1;
      let response: Response;
      try {
        response = await this.fetchFn(url, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'User-Agent': 'PlexBrainz/1.0.0',
          },
          body: JSON.stringify(payload),
          signal,
        });
      } catch (err) {
        if (signal?.aborted) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt <= this.maxRetries) {
          await delay(this.retryBaseDelayMs * attempt, signal);
          continue;
        }
        throw new ListenBrainzClientError(
          `Network error contacting ListenBrainz: ${msg}`,
          undefined,
          true,
        );
      }

      if (response.status === 429 || response.status >= 500) {
        if (attempt <= this.maxRetries) {
          await delay(this.retryBaseDelayMs * attempt, signal);
          continue;
        }
        throw new ListenBrainzClientError(
          `ListenBrainz temporarily unavailable (HTTP ${response.status}).`,
          response.status,
          true,
        );
      }

      if (!response.ok) {
        throw new ListenBrainzClientError(
          `ListenBrainz API returned HTTP ${response.status}.`,
          response.status,
          false,
        );
      }

      let data: unknown;
      try {
        data = await response.json();
      } catch (err) {
        throw new ListenBrainzClientError(
          `Invalid JSON returned by ListenBrainz: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (Array.isArray(data)) {
        return data as T[];
      }
      if (
        typeof data === 'object' &&
        data !== null &&
        'value' in data &&
        Array.isArray((data as { value?: unknown }).value)
      ) {
        return (data as { value: T[] }).value;
      }
      return [];
    }
  }

  async resolveRecordingMbid(params: {
    artist: string;
    track: string;
    signal?: AbortSignal;
  }): Promise<string | null> {
    const artist = params.artist.trim();
    const track = params.track.trim();
    if (!artist || !track) return null;

    const queries = [`${track} ${artist}`];
    const cleaned = cleanTrackTitleForQuery(track);
    if (cleaned && cleaned.toLowerCase() !== track.toLowerCase()) {
      queries.push(`${cleaned} ${artist}`);
    }

    for (const q of queries) {
      const results = await this.postLabsJson<RecordingSearchRaw>(
        '/recording-search/json',
        [{ query: q }],
        params.signal,
      );
      if (results.length === 0) continue;

      let bestMbid: string | null = null;
      let bestScore = 0;

      for (const item of results) {
        const mbid = item.recording_mbid?.trim().toLowerCase();
        if (!mbid) continue;
        const score = scoreRecordingCandidate(item, artist, track);
        if (score > bestScore) {
          bestScore = score;
          bestMbid = mbid;
        }
      }

      if (bestMbid) {
        return bestMbid;
      }
    }

    return null;
  }

  private parseSimilarRecordings(
    raw: SimilarRecordingRaw[],
    limit?: number,
  ): ListenBrainzSimilarTrack[] {
    const parsed: Array<{
      name: string;
      artist: string;
      score: number;
      mbid: string;
      releaseName?: string;
    }> = [];

    for (const item of raw) {
      const name = typeof item.recording_name === 'string' ? item.recording_name.trim() : '';
      const artist =
        typeof item.artist_credit_name === 'string' ? item.artist_credit_name.trim() : '';
      const itemMbid =
        typeof item.recording_mbid === 'string' ? item.recording_mbid.trim().toLowerCase() : '';
      if (!name || !artist || !itemMbid) continue;
      const scoreVal = Number(item.score ?? 0);
      parsed.push({
        name,
        artist,
        score: Number.isFinite(scoreVal) ? scoreVal : 0,
        mbid: itemMbid,
        releaseName:
          typeof item.release_name === 'string' ? item.release_name.trim() || undefined : undefined,
      });
    }

    const maxScore = parsed.reduce((max, item) => (item.score > max ? item.score : max), 0);
    const sliceLimit = limit && limit > 0 ? limit : parsed.length;

    return parsed.slice(0, sliceLimit).map((item) => ({
      ...item,
      match: maxScore > 0 ? Math.min(1, Math.max(0, item.score / maxScore)) : 0,
    }));
  }

  async getSimilarTracks(params: {
    mbid: string;
    limit?: number;
    algorithm?: string;
    signal?: AbortSignal;
  }): Promise<ListenBrainzSimilarTrack[]> {
    const mbid = params.mbid.trim().toLowerCase();
    if (!mbid) {
      return [];
    }

    const raw = await this.postLabsJson<SimilarRecordingRaw>(
      '/similar-recordings/json',
      [
        {
          recording_mbids: [mbid],
          algorithm: params.algorithm ?? this.algorithm,
        },
      ],
      params.signal,
    );

    return this.parseSimilarRecordings(raw, params.limit);
  }

  async getMlhdSimilarTracks(params: {
    mbid: string;
    limit?: number;
    algorithm?: string;
    signal?: AbortSignal;
  }): Promise<ListenBrainzSimilarTrack[]> {
    const mbid = params.mbid.trim().toLowerCase();
    if (!mbid) {
      return [];
    }

    const raw = await this.postLabsJson<SimilarRecordingRaw>(
      '/mlhd-similar-recordings/json',
      [
        {
          recording_mbids: [mbid],
          algorithm: params.algorithm ?? this.mlhdAlgorithm,
        },
      ],
      params.signal,
    );

    return this.parseSimilarRecordings(raw, params.limit);
  }

  async getSimilarArtists(params: {
    artistMbid: string;
    limit?: number;
    algorithm?: string;
    signal?: AbortSignal;
  }): Promise<ListenBrainzSimilarArtist[]> {
    const artistMbid = params.artistMbid.trim().toLowerCase();
    if (!artistMbid) {
      return [];
    }

    const raw = await this.postLabsJson<SimilarArtistRaw>(
      '/similar-artists/json',
      [
        {
          artist_mbids: [artistMbid],
          algorithm: params.algorithm ?? this.similarArtistsAlgorithm,
        },
      ],
      params.signal,
    );

    const parsed: Array<{ name: string; mbid: string; score: number }> = [];
    for (const item of raw) {
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      const mbid = typeof item.artist_mbid === 'string' ? item.artist_mbid.trim().toLowerCase() : '';
      if (!name || !mbid) continue;
      const scoreVal = Number(item.score ?? 0);
      parsed.push({
        name,
        mbid,
        score: Number.isFinite(scoreVal) ? scoreVal : 0,
      });
    }

    const maxScore = parsed.reduce((max, item) => (item.score > max ? item.score : max), 0);
    const sliceLimit = params.limit && params.limit > 0 ? params.limit : parsed.length;

    return parsed.slice(0, sliceLimit).map((item) => ({
      ...item,
      match: maxScore > 0 ? Math.min(1, Math.max(0, item.score / maxScore)) : 0,
    }));
  }

  async resolveArtistMbid(params: {
    artist: string;
    signal?: AbortSignal;
  }): Promise<string | null> {
    const artist = params.artist.trim();
    if (!artist) return null;

    const escaped = artist.replace(/"/g, '\\"');
    const url = `${this.musicBrainzBaseUrl}/artist/?query=${encodeURIComponent(`artist:"${escaped}"`)}&fmt=json&limit=5`;

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'PlexBrainz/1.0.3 (https://github.com/Connection-Refused/PlexBrainz)',
        },
        signal: params.signal,
      });
    } catch {
      return null;
    }

    if (!response.ok) {
      return null;
    }

    let data: MusicBrainzArtistSearchRaw;
    try {
      data = (await response.json()) as MusicBrainzArtistSearchRaw;
    } catch {
      return null;
    }

    const candidates = data.artists ?? [];
    const exactTarget = normalizeExact(artist);
    const looseTarget = normalizeLooseArtist(artist);

    for (const cand of candidates) {
      if (!cand.id || !cand.name) continue;
      if (normalizeExact(cand.name) === exactTarget) {
        return cand.id.trim().toLowerCase();
      }
    }
    for (const cand of candidates) {
      if (!cand.id || !cand.name) continue;
      if (normalizeLooseArtist(cand.name) === looseTarget) {
        return cand.id.trim().toLowerCase();
      }
    }
    return candidates[0]?.id?.trim().toLowerCase() ?? null;
  }
}
