import { normalizePlexUrl } from '../config.js';
import type {
  AddToLidarrResult,
  LidarrProfileOption,
  LidarrRootFolderOption,
  LidarrTestResult,
} from '../../shared/types.js';
import type { FetchLike } from './plexClient.js';

export class LidarrClientError extends Error {
  public readonly statusCode?: number;

  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = 'LidarrClientError';
    this.statusCode = statusCode;
  }
}

interface MusicBrainzReleaseGroup {
  id?: string;
  title?: string;
  'primary-type'?: string;
  'secondary-types'?: string[];
}

interface MusicBrainzRelease {
  id?: string;
  title?: string;
  'release-group'?: MusicBrainzReleaseGroup;
}

interface MusicBrainzRecording {
  id?: string;
  title?: string;
  releases?: MusicBrainzRelease[];
}

const MB_USER_AGENT = 'PlexBrainz/1.3.0 (https://github.com/Connection-Refused/PlexBrainz)';

function pickBestReleaseGroup(releases?: MusicBrainzRelease[]): MusicBrainzReleaseGroup | null {
  if (!Array.isArray(releases) || releases.length === 0) return null;
  const groups = releases
    .map((r) => r['release-group'])
    .filter((rg): rg is MusicBrainzReleaseGroup => Boolean(rg?.id));
  if (groups.length === 0) return null;

  const scoreGroup = (rg: MusicBrainzReleaseGroup): number => {
    const primary = (rg['primary-type'] ?? '').toLowerCase();
    const secondary = (rg['secondary-types'] ?? []).map((s) => s.toLowerCase());
    let score = 0;
    if (primary === 'album') score += 100;
    else if (primary === 'ep') score += 60;
    else if (primary === 'single') score += 40;
    if (secondary.length === 0) score += 30;
    if (secondary.includes('compilation')) score -= 50;
    if (secondary.includes('live')) score -= 20;
    if (secondary.includes('remix')) score -= 20;
    return score;
  };

  return [...groups].sort((a, b) => scoreGroup(b) - scoreGroup(a))[0] ?? null;
}

export class LidarrClient {
  private readonly fetchFn: FetchLike;

  constructor(options: { fetchFn?: FetchLike } = {}) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  private async requestLidarr<T>(
    lidarrUrl: string,
    apiKey: string,
    pathWithQuery: string,
    method: 'GET' | 'POST' = 'GET',
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const baseUrl = normalizePlexUrl(lidarrUrl);
    if (!baseUrl) {
      throw new LidarrClientError('Lidarr URL is not configured.');
    }
    if (!apiKey.trim()) {
      throw new LidarrClientError('Lidarr API Key is not configured.');
    }

    const headers: Record<string, string> = {
      'X-Api-Key': apiKey.trim(),
      Accept: 'application/json',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    let response: Response;
    try {
      response = await this.fetchFn(`${baseUrl}${pathWithQuery}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal,
      });
    } catch (err) {
      throw new LidarrClientError(
        `Failed to connect to Lidarr at ${baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new LidarrClientError(
        `Lidarr returned HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`,
        response.status,
      );
    }

    return (await response.json()) as T;
  }

  async testConnection(
    lidarrUrl: string,
    lidarrApiKey: string,
    signal?: AbortSignal,
  ): Promise<LidarrTestResult> {
    try {
      const [status, qualityProfiles, metadataProfiles, rootFolders] = await Promise.all([
        this.requestLidarr<{ version?: string }>(
          lidarrUrl,
          lidarrApiKey,
          '/api/v1/system/status',
          'GET',
          undefined,
          signal,
        ),
        this.requestLidarr<Array<{ id: number; name: string }>>(
          lidarrUrl,
          lidarrApiKey,
          '/api/v1/qualityprofile',
          'GET',
          undefined,
          signal,
        ),
        this.requestLidarr<Array<{ id: number; name: string }>>(
          lidarrUrl,
          lidarrApiKey,
          '/api/v1/metadataprofile',
          'GET',
          undefined,
          signal,
        ),
        this.requestLidarr<Array<{ id: number; path: string; freeSpace?: number }>>(
          lidarrUrl,
          lidarrApiKey,
          '/api/v1/rootfolder',
          'GET',
          undefined,
          signal,
        ),
      ]);

      return {
        ok: true,
        version: status.version,
        qualityProfiles: qualityProfiles.map((p): LidarrProfileOption => ({ id: p.id, name: p.name })),
        metadataProfiles: metadataProfiles.map((p): LidarrProfileOption => ({ id: p.id, name: p.name })),
        rootFolders: rootFolders.map((r): LidarrRootFolderOption => ({
          id: r.id,
          path: r.path,
          freeSpace: r.freeSpace,
        })),
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async resolveReleaseGroupMbid(
    artist: string,
    title: string,
    recordingMbid?: string | null,
    signal?: AbortSignal,
  ): Promise<{ releaseGroupMbid: string; albumTitle?: string } | null> {
    if (recordingMbid) {
      const url = `https://musicbrainz.org/ws/2/recording/${encodeURIComponent(recordingMbid)}?inc=releases+release-groups&fmt=json`;
      const res = await this.fetchFn(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': MB_USER_AGENT,
        },
        signal,
      });
      if (res.ok) {
        const rec = (await res.json()) as MusicBrainzRecording;
        const rg = pickBestReleaseGroup(rec.releases);
        if (rg?.id) {
          return { releaseGroupMbid: rg.id, albumTitle: rg.title };
        }
      }
    }

    const cleanArtist = artist.replace(/"/g, '').trim();
    const cleanTitle = title.replace(/"/g, '').trim();
    const query = `recording:"${cleanTitle}" AND artist:"${cleanArtist}"`;
    const searchUrl = `https://musicbrainz.org/ws/2/recording?query=${encodeURIComponent(query)}&limit=5&fmt=json`;
    const searchRes = await this.fetchFn(searchUrl, {
      headers: {
        Accept: 'application/json',
        'User-Agent': MB_USER_AGENT,
      },
      signal,
    });
    if (!searchRes.ok) {
      return null;
    }

    const searchData = (await searchRes.json()) as { recordings?: MusicBrainzRecording[] };
    for (const rec of searchData.recordings ?? []) {
      const rg = pickBestReleaseGroup(rec.releases);
      if (rg?.id) {
        return { releaseGroupMbid: rg.id, albumTitle: rg.title };
      }
    }
    return null;
  }

  async addAlbumForTrack(params: {
    lidarrUrl: string;
    lidarrApiKey: string;
    artist: string;
    title: string;
    recordingMbid?: string | null;
    qualityProfileId?: number | null;
    metadataProfileId?: number | null;
    rootFolderPath?: string;
    signal?: AbortSignal;
  }): Promise<AddToLidarrResult> {
    const resolved = await this.resolveReleaseGroupMbid(
      params.artist,
      params.title,
      params.recordingMbid,
      params.signal,
    );
    if (!resolved) {
      return {
        ok: false,
        error: `Could not find a MusicBrainz album release group for "${params.title}" by ${params.artist}.`,
      };
    }

    interface LidarrLookupAlbum {
      id?: number;
      title?: string;
      foreignAlbumId?: string;
      monitored?: boolean;
      artist?: {
        id?: number;
        artistName?: string;
        foreignArtistId?: string;
        qualityProfileId?: number;
        metadataProfileId?: number;
        rootFolderPath?: string;
        monitored?: boolean;
        addOptions?: Record<string, unknown>;
      };
      [key: string]: unknown;
    }

    const lookup = await this.requestLidarr<LidarrLookupAlbum[]>(
      params.lidarrUrl,
      params.lidarrApiKey,
      `/api/v1/album/lookup?term=${encodeURIComponent(`lidarr:${resolved.releaseGroupMbid}`)}`,
      'GET',
      undefined,
      params.signal,
    );

    const album = lookup[0];
    if (!album) {
      return {
        ok: false,
        releaseGroupMbid: resolved.releaseGroupMbid,
        error: `Lidarr could not find release group ${resolved.releaseGroupMbid}.`,
      };
    }

    const artistName = album.artist?.artistName ?? params.artist;
    const albumTitle = album.title ?? resolved.albumTitle ?? 'Unknown Album';

    if (typeof album.id === 'number' && album.id > 0) {
      return {
        ok: true,
        alreadyExists: true,
        artistName,
        albumTitle,
        releaseGroupMbid: resolved.releaseGroupMbid,
      };
    }

    let qualityProfileId = params.qualityProfileId ?? null;
    let metadataProfileId = params.metadataProfileId ?? null;
    let rootFolderPath = (params.rootFolderPath ?? '').trim();

    if (!qualityProfileId || !metadataProfileId || !rootFolderPath) {
      const info = await this.testConnection(params.lidarrUrl, params.lidarrApiKey, params.signal);
      if (!info.ok) {
        return { ok: false, error: info.error ?? 'Failed to fetch Lidarr profiles.' };
      }
      if (!qualityProfileId) {
        qualityProfileId = info.qualityProfiles?.[0]?.id ?? null;
      }
      if (!metadataProfileId) {
        metadataProfileId = info.metadataProfiles?.[0]?.id ?? null;
      }
      if (!rootFolderPath) {
        rootFolderPath = info.rootFolders?.[0]?.path ?? '';
      }
    }

    if (!qualityProfileId || !metadataProfileId || !rootFolderPath) {
      return {
        ok: false,
        error: 'Lidarr is missing a quality profile, metadata profile, or root folder.',
      };
    }

    const payload = {
      ...album,
      monitored: true,
      addOptions: {
        searchForNewAlbum: true,
      },
      artist: {
        ...(album.artist ?? {}),
        qualityProfileId,
        metadataProfileId,
        rootFolderPath,
        monitored: true,
        addOptions: {
          monitor: 'none',
          searchForMissingAlbums: false,
        },
      },
    };

    await this.requestLidarr<unknown>(
      params.lidarrUrl,
      params.lidarrApiKey,
      '/api/v1/album',
      'POST',
      payload,
      params.signal,
    );

    return {
      ok: true,
      alreadyExists: false,
      artistName,
      albumTitle,
      releaseGroupMbid: resolved.releaseGroupMbid,
    };
  }
}
