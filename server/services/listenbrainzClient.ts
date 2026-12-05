import type { FetchLike } from './plexClient.js';
import {
  cleanTrackTitleForQuery,
  normalizeExact,
  normalizeLooseArtist,
  normalizeLooseTitle,
} from './normalize.js';

const LISTENBRAINZ_LABS_BASE = 'https://labs.api.listenbrainz.org';
export const DEFAULT_SIMILAR_RECORDINGS_ALGORITHM =
  'session_based_days_7500_session_300_contribution_5_threshold_15_limit_50_skip_30_top_n_listeners_1000';

export interface ListenBrainzSimilarTrack {
  name: string;
  artist: string;
  match: number;
  score: number;
  mbid: string;
  releaseName?: string;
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

export interface ListenBrainzClientOptions {
  fetchFn?: FetchLike;
  baseUrl?: string;
  algorithm?: string;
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
  private readonly algorithm: string;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;

  constructor(options: ListenBrainzClientOptions = {}) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.baseUrl = (options.baseUrl ?? LISTENBRAINZ_LABS_BASE).replace(/\/+$/, '');
    this.algorithm = options.algorithm ?? DEFAULT_SIMILAR_RECORDINGS_ALGORITHM;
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
    const limit = params.limit && params.limit > 0 ? params.limit : parsed.length;

    return parsed.slice(0, limit).map((item) => ({
      ...item,
      match: maxScore > 0 ? Math.min(1, Math.max(0, item.score / maxScore)) : 0,
    }));
  }
}
