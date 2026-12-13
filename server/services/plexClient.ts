import { normalizePlexUrl } from '../config.js';
import type { UpsertTrackInput } from '../db/trackRepo.js';
import type {
  PlexMusicSection,
  PlexPinStartResult,
  PlexServerConnection,
  PlexServerResource,
} from '../../shared/types.js';

export type FetchLike = typeof globalThis.fetch;

export class PlexClientError extends Error {
  public readonly statusCode?: number;

  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = 'PlexClientError';
    this.statusCode = statusCode;
  }
}

export interface PlexIdentity {
  machineIdentifier: string;
  friendlyName: string;
  version: string;
}

interface PlexMediaContainer<T> {
  MediaContainer?: {
    machineIdentifier?: string;
    friendlyName?: string;
    version?: string;
    size?: number;
    totalSize?: number;
    offset?: number;
    Directory?: T[];
    Metadata?: T[];
  };
}

interface PlexDirectoryRaw {
  key?: string | number;
  title?: string;
  type?: string;
  uuid?: string;
}

interface PlexGuidRaw {
  id?: string;
}

interface PlexTagRaw {
  tag?: string;
}

export interface PlexArtistMetadata {
  ratingKey: string;
  title: string;
  mbid: string | null;
  genres: string[];
  styles: string[];
  moods: string[];
}

interface PlexArtistRaw {
  ratingKey?: string | number;
  title?: string;
  guid?: string;
  Guid?: PlexGuidRaw[];
  Genre?: PlexTagRaw[];
  Style?: PlexTagRaw[];
  Mood?: PlexTagRaw[];
}

interface PlexTrackRaw {
  ratingKey?: string | number;
  grandparentRatingKey?: string | number;
  title?: string;
  originalTitle?: string;
  grandparentTitle?: string;
  parentTitle?: string;
  duration?: number | string;
  index?: number | string;
  parentIndex?: number | string;
  year?: number | string;
  parentYear?: number | string;
  thumb?: string;
  parentThumb?: string;
  guid?: string;
  Guid?: PlexGuidRaw[];
  Genre?: PlexTagRaw[];
  Style?: PlexTagRaw[];
  Mood?: PlexTagRaw[];
}

const MBID_GUID_RE = /^mbid:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function extractPlexTags(tags?: PlexTagRaw[]): string[] {
  if (!Array.isArray(tags)) return [];
  const out: string[] = [];
  for (const item of tags) {
    if (typeof item?.tag === 'string' && item.tag.trim()) {
      out.push(item.tag.trim());
    }
  }
  return out;
}

function extractMbidFromPlexItem(item: { guid?: string; Guid?: PlexGuidRaw[] }): string | null {
  if (Array.isArray(item.Guid)) {
    for (const entry of item.Guid) {
      if (typeof entry?.id !== 'string') continue;
      const match = entry.id.trim().match(MBID_GUID_RE);
      if (match?.[1]) {
        return match[1].toLowerCase();
      }
    }
  }
  if (typeof item.guid === 'string') {
    const match = item.guid.trim().match(MBID_GUID_RE);
    if (match?.[1]) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

interface PlexPlaylistRaw {
  ratingKey?: string | number;
  title?: string;
  playlistType?: string;
  smart?: boolean | number | string;
  leafCount?: number | string;
  duration?: number | string;
  composite?: string;
  thumb?: string;
  updatedAt?: number | string;
}

export interface PlexPlaylistInfo {
  plexPlaylistId: string;
  title: string;
  trackCount: number;
  durationMs: number;
  smart: boolean;
  composite: string | null;
  updatedAt: string | null;
}

export interface PlexPlaylistItemInfo {
  ratingKey: string;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  thumb: string | null;
}

function mapPlexPlaylistRaw(item: PlexPlaylistRaw): PlexPlaylistInfo | null {
  if (item.ratingKey === undefined || item.ratingKey === null || !item.title) {
    return null;
  }
  const updatedNum =
    item.updatedAt !== undefined && item.updatedAt !== null ? Number(item.updatedAt) : NaN;
  const updatedAt =
    Number.isFinite(updatedNum) && updatedNum > 0
      ? new Date(updatedNum * 1000).toISOString()
      : null;

  return {
    plexPlaylistId: String(item.ratingKey),
    title: String(item.title),
    trackCount: Number(item.leafCount ?? 0) || 0,
    durationMs: Number(item.duration ?? 0) || 0,
    smart: item.smart === true || item.smart === 1 || item.smart === '1',
    composite: item.composite ? String(item.composite) : item.thumb ? String(item.thumb) : null,
    updatedAt,
  };
}

export interface PlexClientOptions {
  fetchFn?: FetchLike;
  clientIdentifier?: string;
  productName?: string;
  productVersion?: string;
  pageSize?: number;
}

export class PlexClient {
  private readonly fetchFn: FetchLike;
  private readonly clientIdentifier: string;
  private readonly productName: string;
  private readonly productVersion: string;
  private readonly pageSize: number;

  constructor(options: PlexClientOptions = {}) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.clientIdentifier = options.clientIdentifier ?? 'plexbrainz-playlist-builder';
    this.productName = options.productName ?? 'PlexBrainz';
    this.productVersion = options.productVersion ?? '1.0.0';
    this.pageSize = options.pageSize ?? 1000;
  }

  private buildHeaders(plexToken: string, acceptJson = true): Record<string, string> {
    const headers: Record<string, string> = {
      'X-Plex-Token': plexToken,
      'X-Plex-Client-Identifier': this.clientIdentifier,
      'X-Plex-Product': this.productName,
      'X-Plex-Version': this.productVersion,
    };
    if (acceptJson) {
      headers['Accept'] = 'application/json';
    }
    return headers;
  }

  private requireConfig(plexUrl: string, plexToken: string): string {
    const normalized = normalizePlexUrl(plexUrl);
    if (!normalized) {
      throw new PlexClientError('Plex Server URL is not configured.');
    }
    if (!plexToken.trim()) {
      throw new PlexClientError('Plex Token is not configured.');
    }
    return normalized;
  }

  private async requestJson<T>(
    plexUrl: string,
    plexToken: string,
    pathWithQuery: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET',
    signal?: AbortSignal,
  ): Promise<T> {
    const baseUrl = this.requireConfig(plexUrl, plexToken);
    const url = `${baseUrl}${pathWithQuery}`;

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method,
        headers: this.buildHeaders(plexToken, true),
        signal,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new PlexClientError(`Unable to reach Plex server at ${baseUrl}: ${msg}`);
    }

    if (!response.ok) {
      let detail = '';
      try {
        const bodyText = await response.text();
        if (bodyText && bodyText.length < 300) {
          detail = ` (${bodyText.trim()})`;
        }
      } catch {
        // Ignore unreadable error body
      }
      if (response.status === 401 || response.status === 403) {
        throw new PlexClientError(
          `Plex authentication failed (HTTP ${response.status}). Check your X-Plex-Token.`,
          response.status,
        );
      }
      throw new PlexClientError(
        `Plex API request failed with HTTP ${response.status} on ${method} ${pathWithQuery}${detail}`,
        response.status,
      );
    }

    const contentType = response.headers.get('content-type') ?? '';
    const text = await response.text();
    if (!text.trim()) {
      return {} as T;
    }
    if (contentType.includes('json') || text.trim().startsWith('{')) {
      try {
        return JSON.parse(text) as T;
      } catch (err) {
        throw new PlexClientError(
          `Failed to parse Plex JSON response: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return {} as T;
  }

  async getIdentity(plexUrl: string, plexToken: string, signal?: AbortSignal): Promise<PlexIdentity> {
    const payload = await this.requestJson<PlexMediaContainer<unknown>>(
      plexUrl,
      plexToken,
      '/',
      'GET',
      signal,
    );
    const mc = payload.MediaContainer;
    const machineIdentifier = mc?.machineIdentifier?.trim();
    if (!machineIdentifier) {
      throw new PlexClientError('Plex server response did not include machineIdentifier.');
    }
    return {
      machineIdentifier,
      friendlyName: mc?.friendlyName?.trim() || 'Plex Media Server',
      version: mc?.version?.trim() || 'unknown',
    };
  }

  async getMusicSections(
    plexUrl: string,
    plexToken: string,
    signal?: AbortSignal,
  ): Promise<PlexMusicSection[]> {
    const payload = await this.requestJson<PlexMediaContainer<PlexDirectoryRaw>>(
      plexUrl,
      plexToken,
      '/library/sections',
      'GET',
      signal,
    );
    const directories = payload.MediaContainer?.Directory ?? [];
    return directories
      .filter((dir) => dir.type === 'artist' && dir.key !== undefined)
      .map((dir) => ({
        key: String(dir.key),
        title: String(dir.title ?? `Music (${dir.key})`),
        type: String(dir.type ?? 'artist'),
        uuid: dir.uuid ? String(dir.uuid) : undefined,
      }));
  }

  async getSectionTracks(
    plexUrl: string,
    plexToken: string,
    sectionId: string,
    signal?: AbortSignal,
  ): Promise<UpsertTrackInput[]> {
    const collected: UpsertTrackInput[] = [];
    let start = 0;

    while (true) {
      const query = `/library/sections/${encodeURIComponent(sectionId)}/all?type=10&includeGuids=1&X-Plex-Container-Start=${start}&X-Plex-Container-Size=${this.pageSize}`;
      const payload = await this.requestJson<PlexMediaContainer<PlexTrackRaw>>(
        plexUrl,
        plexToken,
        query,
        'GET',
        signal,
      );

      const mc = payload.MediaContainer;
      const metadata = mc?.Metadata ?? [];
      if (metadata.length === 0) {
        break;
      }

      for (const item of metadata) {
        if (item.ratingKey === undefined || !item.title) continue;
        const albumArtist = String(item.grandparentTitle ?? item.originalTitle ?? 'Unknown Artist');
        const artist = String(item.originalTitle || item.grandparentTitle || 'Unknown Artist');
        const yearRaw = item.parentYear ?? item.year;
        const yearNum = yearRaw !== undefined && yearRaw !== '' ? Number(yearRaw) : null;

        collected.push({
          ratingKey: String(item.ratingKey),
          grandparentRatingKey:
            item.grandparentRatingKey !== undefined ? String(item.grandparentRatingKey) : null,
          sectionId,
          title: String(item.title),
          artist,
          albumArtist,
          album: String(item.parentTitle ?? ''),
          durationMs: Number(item.duration ?? 0) || 0,
          trackNumber: item.index !== undefined ? Number(item.index) : null,
          discNumber: item.parentIndex !== undefined ? Number(item.parentIndex) : null,
          year: yearNum !== null && Number.isFinite(yearNum) ? yearNum : null,
          thumb: item.thumb ? String(item.thumb) : item.parentThumb ? String(item.parentThumb) : null,
          mbid: extractMbidFromPlexItem(item),
          genres: extractPlexTags(item.Genre),
          styles: extractPlexTags(item.Style),
          moods: extractPlexTags(item.Mood),
        });
      }

      start += metadata.length;
      const totalSize = mc?.totalSize !== undefined ? Number(mc.totalSize) : undefined;
      if (totalSize !== undefined && start >= totalSize) {
        break;
      }
      if (totalSize === undefined && metadata.length < this.pageSize) {
        break;
      }
    }

    return collected;
  }

  async getSectionArtists(
    plexUrl: string,
    plexToken: string,
    sectionId: string,
    signal?: AbortSignal,
  ): Promise<PlexArtistMetadata[]> {
    const collected: PlexArtistMetadata[] = [];
    let start = 0;

    while (true) {
      const query = `/library/sections/${encodeURIComponent(sectionId)}/all?type=8&includeGuids=1&X-Plex-Container-Start=${start}&X-Plex-Container-Size=${this.pageSize}`;
      const payload = await this.requestJson<PlexMediaContainer<PlexArtistRaw>>(
        plexUrl,
        plexToken,
        query,
        'GET',
        signal,
      );

      const mc = payload.MediaContainer;
      const metadata = mc?.Metadata ?? [];
      if (metadata.length === 0) {
        break;
      }

      for (const item of metadata) {
        if (item.ratingKey === undefined || !item.title) continue;
        collected.push({
          ratingKey: String(item.ratingKey),
          title: String(item.title),
          mbid: extractMbidFromPlexItem(item),
          genres: extractPlexTags(item.Genre),
          styles: extractPlexTags(item.Style),
          moods: extractPlexTags(item.Mood),
        });
      }

      start += metadata.length;
      const totalSize = mc?.totalSize !== undefined ? Number(mc.totalSize) : undefined;
      if (totalSize !== undefined && start >= totalSize) {
        break;
      }
      if (totalSize === undefined && metadata.length < this.pageSize) {
        break;
      }
    }

    return collected;
  }

  buildMetadataUri(machineIdentifier: string, ratingKeys: string[]): string {
    if (!machineIdentifier.trim()) {
      throw new PlexClientError('Plex machineIdentifier is required to build playlist URIs.');
    }
    if (ratingKeys.length === 0) {
      throw new PlexClientError('At least one ratingKey is required to build a playlist URI.');
    }
    const keysParam = ratingKeys.map((k) => encodeURIComponent(k)).join(',');
    return `server://${encodeURIComponent(machineIdentifier)}/com.plexapp.plugins.library/library/metadata/${keysParam}`;
  }

  async createPlaylist(
    plexUrl: string,
    plexToken: string,
    title: string,
    uri: string,
    signal?: AbortSignal,
  ): Promise<{ plexPlaylistId: string }> {
    const query =
      `/playlists?type=audio&smart=0` +
      `&title=${encodeURIComponent(title)}` +
      `&uri=${encodeURIComponent(uri)}`;
    const payload = await this.requestJson<PlexMediaContainer<PlexPlaylistRaw>>(
      plexUrl,
      plexToken,
      query,
      'POST',
      signal,
    );
    const created = payload.MediaContainer?.Metadata?.[0];
    if (!created?.ratingKey) {
      throw new PlexClientError('Plex did not return a playlist ratingKey when creating playlist.');
    }
    return { plexPlaylistId: String(created.ratingKey) };
  }

  async addItemsToPlaylist(
    plexUrl: string,
    plexToken: string,
    plexPlaylistId: string,
    uri: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const query = `/playlists/${encodeURIComponent(plexPlaylistId)}/items?uri=${encodeURIComponent(uri)}`;
    await this.requestJson<unknown>(plexUrl, plexToken, query, 'PUT', signal);
  }

  async clearPlaylistItems(
    plexUrl: string,
    plexToken: string,
    plexPlaylistId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const query = `/playlists/${encodeURIComponent(plexPlaylistId)}/items`;
    await this.requestJson<unknown>(plexUrl, plexToken, query, 'DELETE', signal);
  }

  async renamePlaylist(
    plexUrl: string,
    plexToken: string,
    plexPlaylistId: string,
    title: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const query = `/playlists/${encodeURIComponent(plexPlaylistId)}?title=${encodeURIComponent(title)}`;
    await this.requestJson<unknown>(plexUrl, plexToken, query, 'PUT', signal);
  }

  async deletePlaylist(
    plexUrl: string,
    plexToken: string,
    plexPlaylistId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const query = `/playlists/${encodeURIComponent(plexPlaylistId)}`;
    await this.requestJson<unknown>(plexUrl, plexToken, query, 'DELETE', signal);
  }

  async listAudioPlaylists(
    plexUrl: string,
    plexToken: string,
    signal?: AbortSignal,
  ): Promise<PlexPlaylistInfo[]> {
    const query = '/playlists?type=15&playlistType=audio';
    const payload = await this.requestJson<PlexMediaContainer<PlexPlaylistRaw>>(
      plexUrl,
      plexToken,
      query,
      'GET',
      signal,
    );
    const items = payload.MediaContainer?.Metadata ?? [];
    const results: PlexPlaylistInfo[] = [];
    for (const item of items) {
      if (item.playlistType && item.playlistType !== 'audio') continue;
      const mapped = mapPlexPlaylistRaw(item);
      if (mapped) {
        results.push(mapped);
      }
    }
    return results;
  }

  async getPlaylistDetails(
    plexUrl: string,
    plexToken: string,
    plexPlaylistId: string,
    signal?: AbortSignal,
  ): Promise<PlexPlaylistInfo> {
    const query = `/playlists/${encodeURIComponent(plexPlaylistId)}`;
    const payload = await this.requestJson<PlexMediaContainer<PlexPlaylistRaw>>(
      plexUrl,
      plexToken,
      query,
      'GET',
      signal,
    );
    const item = payload.MediaContainer?.Metadata?.[0];
    const mapped = item ? mapPlexPlaylistRaw(item) : null;
    if (!mapped) {
      throw new PlexClientError(`Plex playlist ${plexPlaylistId} was not found.`, 404);
    }
    return mapped;
  }

  async getPlaylistItems(
    plexUrl: string,
    plexToken: string,
    plexPlaylistId: string,
    signal?: AbortSignal,
  ): Promise<PlexPlaylistItemInfo[]> {
    const collected: PlexPlaylistItemInfo[] = [];
    let start = 0;

    while (true) {
      const query = `/playlists/${encodeURIComponent(plexPlaylistId)}/items?X-Plex-Container-Start=${start}&X-Plex-Container-Size=${this.pageSize}`;
      const payload = await this.requestJson<PlexMediaContainer<PlexTrackRaw>>(
        plexUrl,
        plexToken,
        query,
        'GET',
        signal,
      );

      const mc = payload.MediaContainer;
      const metadata = mc?.Metadata ?? [];
      if (metadata.length === 0) {
        break;
      }

      for (const item of metadata) {
        if (item.ratingKey === undefined || item.ratingKey === null) continue;
        collected.push({
          ratingKey: String(item.ratingKey),
          title: item.title ? String(item.title) : 'Unknown Track',
          artist: String(item.originalTitle || item.grandparentTitle || 'Unknown Artist'),
          album: item.parentTitle ? String(item.parentTitle) : '',
          durationMs: Number(item.duration ?? 0) || 0,
          thumb: item.thumb ? String(item.thumb) : item.parentThumb ? String(item.parentThumb) : null,
        });
      }

      start += metadata.length;
      const totalSize = mc?.totalSize !== undefined ? Number(mc.totalSize) : undefined;
      if (totalSize !== undefined && start >= totalSize) {
        break;
      }
      if (totalSize === undefined && metadata.length < this.pageSize) {
        break;
      }
    }

    return collected;
  }

  async fetchArtwork(
    plexUrl: string,
    plexToken: string,
    thumbPath: string,
    signal?: AbortSignal,
  ): Promise<{ contentType: string; buffer: Buffer }> {
    const baseUrl = this.requireConfig(plexUrl, plexToken);
    if (!thumbPath.startsWith('/') || thumbPath.startsWith('//')) {
      throw new PlexClientError('Invalid Plex artwork path.');
    }
    const url = `${baseUrl}${thumbPath}`;
    const response = await this.fetchFn(url, {
      method: 'GET',
      headers: this.buildHeaders(plexToken, false),
      signal,
    });
    if (!response.ok) {
      throw new PlexClientError(`Plex artwork request failed with HTTP ${response.status}`, response.status);
    }
    const contentType = response.headers.get('content-type') || 'image/jpeg';
    const arrayBuffer = await response.arrayBuffer();
    return {
      contentType,
      buffer: Buffer.from(arrayBuffer),
    };
  }

  private buildPlexTvHeaders(clientIdentifier: string, authToken?: string): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-Plex-Product': this.productName,
      'X-Plex-Version': this.productVersion,
      'X-Plex-Client-Identifier': clientIdentifier,
    };
    if (authToken) {
      headers['X-Plex-Token'] = authToken;
    }
    return headers;
  }

  private async requestPlexTvJson<T>(
    url: string,
    clientIdentifier: string,
    method: 'GET' | 'POST' = 'GET',
    authToken?: string,
    signal?: AbortSignal,
  ): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method,
        headers: this.buildPlexTvHeaders(clientIdentifier, authToken),
        signal,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new PlexClientError(`Failed to reach plex.tv: ${msg}`);
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new PlexClientError(
        `plex.tv returned HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`,
        response.status,
      );
    }

    try {
      return (await response.json()) as T;
    } catch {
      throw new PlexClientError('plex.tv returned invalid JSON.', response.status);
    }
  }

  async createAuthPin(clientIdentifier: string, signal?: AbortSignal): Promise<PlexPinStartResult> {
    const raw = await this.requestPlexTvJson<{
      id?: number;
      code?: string;
      expiresAt?: string | null;
    }>('https://plex.tv/api/v2/pins?strong=true', clientIdentifier, 'POST', undefined, signal);

    if (typeof raw.id !== 'number' || !raw.code) {
      throw new PlexClientError('plex.tv did not return a valid PIN id and code.');
    }

    const params = new URLSearchParams({
      clientID: clientIdentifier,
      code: raw.code,
      'context[device][product]': this.productName,
      'context[device][version]': this.productVersion,
    });

    return {
      pinId: raw.id,
      code: raw.code,
      authUrl: `https://app.plex.tv/auth#?${params.toString()}`,
      clientIdentifier,
      expiresAt: raw.expiresAt ?? null,
    };
  }

  async checkAuthPin(
    pinId: number,
    clientIdentifier: string,
    signal?: AbortSignal,
  ): Promise<{ authorized: boolean; authToken: string | null; expiresAt: string | null }> {
    const raw = await this.requestPlexTvJson<{
      id?: number;
      code?: string;
      authToken?: string | null;
      expiresAt?: string | null;
    }>(`https://plex.tv/api/v2/pins/${pinId}`, clientIdentifier, 'GET', undefined, signal);

    const token = typeof raw.authToken === 'string' && raw.authToken.trim() !== '' ? raw.authToken.trim() : null;
    return {
      authorized: token !== null,
      authToken: token,
      expiresAt: raw.expiresAt ?? null,
    };
  }

  async getAccountResources(
    authToken: string,
    clientIdentifier: string,
    signal?: AbortSignal,
  ): Promise<PlexServerResource[]> {
    interface RawConnection {
      uri?: string;
      local?: boolean;
      relay?: boolean;
      protocol?: string;
      address?: string;
      port?: number;
    }
    interface RawResource {
      name?: string;
      clientIdentifier?: string;
      provides?: string;
      owned?: boolean;
      productVersion?: string;
      connections?: RawConnection[];
    }

    const raw = await this.requestPlexTvJson<RawResource[]>(
      'https://plex.tv/api/v2/resources?includeHttps=1&includeRelay=1',
      clientIdentifier,
      'GET',
      authToken,
      signal,
    );

    if (!Array.isArray(raw)) {
      return [];
    }

    const servers: PlexServerResource[] = [];
    for (const entry of raw) {
      const provides = String(entry.provides ?? '')
        .split(',')
        .map((s) => s.trim());
      if (!provides.includes('server') || !entry.clientIdentifier) continue;

      const connections: PlexServerConnection[] = (entry.connections ?? [])
        .filter((c): c is RawConnection & { uri: string } => typeof c.uri === 'string' && c.uri.trim() !== '')
        .map((c) => ({
          uri: normalizePlexUrl(c.uri),
          local: Boolean(c.local),
          relay: Boolean(c.relay),
          protocol: String(c.protocol ?? 'http'),
          address: String(c.address ?? ''),
          port: Number(c.port ?? 32400) || 32400,
        }));

      if (connections.length === 0) continue;

      const sortedConnections = [...connections].sort((a, b) => {
        const rank = (c: PlexServerConnection) => {
          if (c.local && !c.relay) return 0;
          if (!c.relay) return 1;
          return 2;
        };
        return rank(a) - rank(b);
      });

      servers.push({
        name: entry.name ? String(entry.name) : 'Plex Media Server',
        machineIdentifier: String(entry.clientIdentifier),
        owned: Boolean(entry.owned),
        productVersion: entry.productVersion ? String(entry.productVersion) : '',
        connections: sortedConnections,
        preferredUri: sortedConnections[0]!.uri,
      });
    }

    servers.sort((a, b) => {
      if (a.owned !== b.owned) return a.owned ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    return servers;
  }
}
