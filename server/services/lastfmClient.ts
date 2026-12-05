import type { FetchLike } from './plexClient.js';

const LASTFM_API_BASE = 'https://ws.audioscrobbler.com/2.0/';

export interface LastFmSimilarTrack {
  name: string;
  artist: string;
  match: number;
  mbid?: string;
  url?: string;
}

export class LastFmClientError extends Error {
  public readonly code?: number;
  public readonly retryable: boolean;

  constructor(message: string, code?: number, retryable = false) {
    super(message);
    this.name = 'LastFmClientError';
    this.code = code;
    this.retryable = retryable;
  }
}

interface LastFmTrackRaw {
  name?: string;
  artist?: string | { name?: string };
  match?: string | number;
  mbid?: string;
  url?: string;
}

interface LastFmSimilarResponse {
  error?: number;
  message?: string;
  similartracks?: {
    track?: LastFmTrackRaw | LastFmTrackRaw[];
  };
}

export interface LastFmClientOptions {
  fetchFn?: FetchLike;
  baseUrl?: string;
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

export class LastFmClient {
  private readonly fetchFn: FetchLike;
  private readonly baseUrl: string;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;

  constructor(options: LastFmClientOptions = {}) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.baseUrl = options.baseUrl ?? LASTFM_API_BASE;
    this.maxRetries = options.maxRetries ?? 2;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 400;
  }

  async getSimilarTracks(params: {
    apiKey: string;
    artist: string;
    track: string;
    limit?: number;
    autocorrect?: 0 | 1;
    signal?: AbortSignal;
  }): Promise<LastFmSimilarTrack[]> {
    const apiKey = params.apiKey.trim();
    if (!apiKey) {
      throw new LastFmClientError('Last.fm API key is not configured.', 10, false);
    }

    const searchParams = new URLSearchParams({
      method: 'track.getSimilar',
      artist: params.artist,
      track: params.track,
      autocorrect: String(params.autocorrect ?? 1),
      limit: String(params.limit ?? 100),
      api_key: apiKey,
      format: 'json',
    });

    const url = `${this.baseUrl}?${searchParams.toString()}`;

    let attempt = 0;
    while (true) {
      attempt += 1;
      let response: Response;
      try {
        response = await this.fetchFn(url, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'User-Agent': 'Plex.FM/1.0.0',
          },
          signal: params.signal,
        });
      } catch (err) {
        if (params.signal?.aborted) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt <= this.maxRetries) {
          await delay(this.retryBaseDelayMs * attempt, params.signal);
          continue;
        }
        throw new LastFmClientError(`Network error contacting Last.fm: ${msg}`, undefined, true);
      }

      if (response.status === 429 || response.status >= 500) {
        if (attempt <= this.maxRetries) {
          await delay(this.retryBaseDelayMs * attempt, params.signal);
          continue;
        }
        throw new LastFmClientError(
          `Last.fm temporarily unavailable (HTTP ${response.status}).`,
          response.status,
          true,
        );
      }

      if (!response.ok) {
        throw new LastFmClientError(
          `Last.fm API returned HTTP ${response.status}.`,
          response.status,
          false,
        );
      }

      let data: LastFmSimilarResponse;
      try {
        data = (await response.json()) as LastFmSimilarResponse;
      } catch (err) {
        throw new LastFmClientError(
          `Invalid JSON returned by Last.fm: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (typeof data.error === 'number') {
        // Error 6: "Track not found" — normal dead-end for obscure/unmatched tracks
        if (data.error === 6) {
          return [];
        }
        // Error 29: Rate limit exceeded, Error 11/16: Service temporarily offline
        if ((data.error === 29 || data.error === 11 || data.error === 16) && attempt <= this.maxRetries) {
          await delay(this.retryBaseDelayMs * attempt * 2, params.signal);
          continue;
        }
        throw new LastFmClientError(
          `Last.fm API error ${data.error}: ${data.message ?? 'Unknown error'}`,
          data.error,
          data.error === 29 || data.error === 11 || data.error === 16,
        );
      }

      const rawTracks = data.similartracks?.track;
      if (!rawTracks) {
        return [];
      }

      const list = Array.isArray(rawTracks) ? rawTracks : [rawTracks];
      const parsed: LastFmSimilarTrack[] = [];
      for (const item of list) {
        const name = typeof item.name === 'string' ? item.name.trim() : '';
        const artistName =
          typeof item.artist === 'string'
            ? item.artist.trim()
            : typeof item.artist?.name === 'string'
              ? item.artist.name.trim()
              : '';
        if (!name || !artistName) continue;
        const matchVal = Number(item.match ?? 0);
        parsed.push({
          name,
          artist: artistName,
          match: Number.isFinite(matchVal) ? matchVal : 0,
          mbid: item.mbid?.trim() || undefined,
          url: item.url?.trim() || undefined,
        });
      }

      return parsed;
    }
  }
}
