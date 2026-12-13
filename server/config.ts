import path from 'node:path';
import type { AppSettings, PublicSettings } from '../shared/types.js';

export interface EnvDefaults {
  port: number;
  host: string;
  dbPath: string;
  plexUrl: string;
  plexToken: string;
  plexSectionIds: string[];
  syncIntervalMinutes: number;
  lidarrUrl?: string;
  lidarrApiKey?: string;
}

export function parseSectionIds(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function parseSyncInterval(raw: string | undefined, fallback = 60): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
}

export function loadEnvDefaults(env: NodeJS.ProcessEnv = process.env): EnvDefaults {
  const portRaw = Number(env.PORT ?? 3001);
  const port = Number.isFinite(portRaw) && portRaw > 0 && portRaw <= 65535 ? Math.floor(portRaw) : 3001;
  const host = (env.HOST ?? '127.0.0.1').trim() || '127.0.0.1';
  const dbPath = env.DB_PATH?.trim() || path.resolve(process.cwd(), 'data', 'plexbrainz.db');

  return {
    port,
    host,
    dbPath,
    plexUrl: normalizePlexUrl(env.PLEX_URL ?? ''),
    plexToken: (env.PLEX_TOKEN ?? '').trim(),
    plexSectionIds: parseSectionIds(env.PLEX_SECTION_IDS),
    syncIntervalMinutes: parseSyncInterval(env.SYNC_INTERVAL_MINUTES, 60),
    lidarrUrl: normalizePlexUrl(env.LIDARR_URL ?? ''),
    lidarrApiKey: (env.LIDARR_API_KEY ?? '').trim(),
  };
}

export function normalizePlexUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.replace(/\/+$/, '');
}

export function validatePlexUrl(raw: string): string | null {
  const trimmed = normalizePlexUrl(raw);
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'Plex Server URL must start with http:// or https://';
    }
    return null;
  } catch {
    return 'Plex Server URL must be a valid URL (e.g. http://192.168.1.10:32400)';
  }
}

export function toPublicSettings(settings: AppSettings): PublicSettings {
  return {
    plexUrl: settings.plexUrl,
    hasPlexToken: settings.plexToken.length > 0,
    plexMachineId: settings.plexMachineId,
    plexSectionIds: settings.plexSectionIds,
    syncIntervalMinutes: settings.syncIntervalMinutes,
    defaultArtistCooldown: settings.defaultArtistCooldown,
    defaultDiscoveryBias: settings.defaultDiscoveryBias,
    defaultSimilarLimit: settings.defaultSimilarLimit,
    lidarrUrl: settings.lidarrUrl,
    hasLidarrApiKey: settings.lidarrApiKey.length > 0,
    lidarrQualityProfileId: settings.lidarrQualityProfileId,
    lidarrMetadataProfileId: settings.lidarrMetadataProfileId,
    lidarrRootFolderPath: settings.lidarrRootFolderPath,
  };
}
