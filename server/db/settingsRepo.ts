import crypto from 'node:crypto';
import type { AppDatabase } from './database.js';
import {
  normalizePlexUrl,
  parseSectionIds,
  parseSyncInterval,
  type EnvDefaults,
} from '../config.js';
import type { AppSettings, UpdateSettingsPayload } from '../../shared/types.js';

const SETTING_KEYS = {
  plexUrl: 'plex_url',
  plexToken: 'plex_token',
  plexMachineId: 'plex_machine_id',
  plexClientIdentifier: 'plex_client_identifier',
  plexSectionIds: 'plex_section_ids',
  syncIntervalMinutes: 'sync_interval_minutes',
  defaultArtistCooldown: 'default_artist_cooldown',
  defaultDiscoveryBias: 'default_discovery_bias',
  defaultSimilarLimit: 'default_similar_limit',
  lidarrUrl: 'lidarr_url',
  lidarrApiKey: 'lidarr_api_key',
  lidarrQualityProfileId: 'lidarr_quality_profile_id',
  lidarrMetadataProfileId: 'lidarr_metadata_profile_id',
  lidarrRootFolderPath: 'lidarr_root_folder_path',
} as const;

export const DEFAULT_ARTIST_COOLDOWN = 2;
export const DEFAULT_DISCOVERY_BIAS = 0;
export const DEFAULT_SIMILAR_LIMIT = 100;

function parseBoundedInt(raw: string | null, min: number, max: number, fallback: number): number {
  if (raw === null || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function parseBoundedFloat(raw: string | null, min: number, max: number, fallback: number): number {
  if (raw === null || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export class SettingsRepo {
  constructor(
    private readonly database: AppDatabase,
    private readonly envDefaults: EnvDefaults,
  ) {}

  private getRaw(key: string): string | null {
    const row = this.database.db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row ? String(row.value) : null;
  }

  private setRaw(key: string, value: string, now: string): void {
    this.database.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, now);
  }

  getSettings(): AppSettings {
    const plexUrlRaw = this.getRaw(SETTING_KEYS.plexUrl);
    const plexTokenRaw = this.getRaw(SETTING_KEYS.plexToken);
    const plexMachineIdRaw = this.getRaw(SETTING_KEYS.plexMachineId);
    const plexSectionIdsRaw = this.getRaw(SETTING_KEYS.plexSectionIds);
    const syncIntervalRaw = this.getRaw(SETTING_KEYS.syncIntervalMinutes);
    const artistCooldownRaw = this.getRaw(SETTING_KEYS.defaultArtistCooldown);
    const discoveryBiasRaw = this.getRaw(SETTING_KEYS.defaultDiscoveryBias);
    const similarLimitRaw = this.getRaw(SETTING_KEYS.defaultSimilarLimit);
    const lidarrUrlRaw = this.getRaw(SETTING_KEYS.lidarrUrl);
    const lidarrApiKeyRaw = this.getRaw(SETTING_KEYS.lidarrApiKey);
    const lidarrQualityRaw = this.getRaw(SETTING_KEYS.lidarrQualityProfileId);
    const lidarrMetadataRaw = this.getRaw(SETTING_KEYS.lidarrMetadataProfileId);
    const lidarrRootFolderRaw = this.getRaw(SETTING_KEYS.lidarrRootFolderPath);

    let plexSectionIds = this.envDefaults.plexSectionIds;
    if (plexSectionIdsRaw !== null) {
      try {
        const parsed = JSON.parse(plexSectionIdsRaw);
        if (Array.isArray(parsed)) {
          plexSectionIds = parsed.map((v) => String(v).trim()).filter(Boolean);
        }
      } catch {
        plexSectionIds = parseSectionIds(plexSectionIdsRaw);
      }
    }

    return {
      plexUrl: plexUrlRaw !== null ? normalizePlexUrl(plexUrlRaw) : this.envDefaults.plexUrl,
      plexToken: plexTokenRaw !== null ? plexTokenRaw : this.envDefaults.plexToken,
      plexMachineId: plexMachineIdRaw !== null ? plexMachineIdRaw : '',
      plexSectionIds,
      syncIntervalMinutes:
        syncIntervalRaw !== null
          ? parseSyncInterval(syncIntervalRaw, this.envDefaults.syncIntervalMinutes)
          : this.envDefaults.syncIntervalMinutes,
      defaultArtistCooldown: parseBoundedInt(artistCooldownRaw, 0, 20, DEFAULT_ARTIST_COOLDOWN),
      defaultDiscoveryBias: parseBoundedFloat(discoveryBiasRaw, 0, 1, DEFAULT_DISCOVERY_BIAS),
      defaultSimilarLimit: parseBoundedInt(similarLimitRaw, 20, 200, DEFAULT_SIMILAR_LIMIT),
      lidarrUrl:
        lidarrUrlRaw !== null ? normalizePlexUrl(lidarrUrlRaw) : (this.envDefaults.lidarrUrl ?? ''),
      lidarrApiKey:
        lidarrApiKeyRaw !== null ? lidarrApiKeyRaw : (this.envDefaults.lidarrApiKey ?? ''),
      lidarrQualityProfileId:
        lidarrQualityRaw !== null && Number.isInteger(Number(lidarrQualityRaw)) && Number(lidarrQualityRaw) > 0
          ? Number(lidarrQualityRaw)
          : null,
      lidarrMetadataProfileId:
        lidarrMetadataRaw !== null && Number.isInteger(Number(lidarrMetadataRaw)) && Number(lidarrMetadataRaw) > 0
          ? Number(lidarrMetadataRaw)
          : null,
      lidarrRootFolderPath: lidarrRootFolderRaw !== null ? lidarrRootFolderRaw.trim() : '',
    };
  }

  updateSettings(patch: UpdateSettingsPayload): AppSettings {
    const now = new Date().toISOString();
    this.database.transaction(() => {
      if (patch.plexUrl !== undefined) {
        const normalized = normalizePlexUrl(patch.plexUrl);
        const existingUrl = this.getSettings().plexUrl;
        this.setRaw(SETTING_KEYS.plexUrl, normalized, now);
        // Reset cached machine identifier when switching Plex servers
        if (normalized !== existingUrl && patch.plexMachineId === undefined) {
          this.setRaw(SETTING_KEYS.plexMachineId, '', now);
        }
      }

      if (patch.plexMachineId !== undefined) {
        this.setRaw(SETTING_KEYS.plexMachineId, patch.plexMachineId.trim(), now);
      }

      if (patch.clearPlexToken) {
        this.setRaw(SETTING_KEYS.plexToken, '', now);
      } else if (patch.plexToken !== undefined && patch.plexToken.trim() !== '') {
        this.setRaw(SETTING_KEYS.plexToken, patch.plexToken.trim(), now);
      }

      if (patch.plexSectionIds !== undefined) {
        const cleaned = Array.from(
          new Set(patch.plexSectionIds.map((s) => String(s).trim()).filter(Boolean)),
        );
        this.setRaw(SETTING_KEYS.plexSectionIds, JSON.stringify(cleaned), now);
      }

      if (patch.syncIntervalMinutes !== undefined) {
        const interval = Math.max(0, Math.floor(Number(patch.syncIntervalMinutes)));
        if (Number.isFinite(interval)) {
          this.setRaw(SETTING_KEYS.syncIntervalMinutes, String(interval), now);
        }
      }

      if (patch.defaultArtistCooldown !== undefined) {
        const cooldown = Math.min(20, Math.max(0, Math.floor(Number(patch.defaultArtistCooldown))));
        if (Number.isFinite(cooldown)) {
          this.setRaw(SETTING_KEYS.defaultArtistCooldown, String(cooldown), now);
        }
      }

      if (patch.defaultDiscoveryBias !== undefined) {
        const bias = Math.min(1, Math.max(0, Number(patch.defaultDiscoveryBias)));
        if (Number.isFinite(bias)) {
          this.setRaw(SETTING_KEYS.defaultDiscoveryBias, String(bias), now);
        }
      }

      if (patch.defaultSimilarLimit !== undefined) {
        const similarLimit = Math.min(200, Math.max(20, Math.floor(Number(patch.defaultSimilarLimit))));
        if (Number.isFinite(similarLimit)) {
          this.setRaw(SETTING_KEYS.defaultSimilarLimit, String(similarLimit), now);
        }
      }

      if (patch.lidarrUrl !== undefined) {
        this.setRaw(SETTING_KEYS.lidarrUrl, normalizePlexUrl(patch.lidarrUrl), now);
      }

      if (patch.clearLidarrApiKey) {
        this.setRaw(SETTING_KEYS.lidarrApiKey, '', now);
      } else if (patch.lidarrApiKey !== undefined && patch.lidarrApiKey.trim() !== '') {
        this.setRaw(SETTING_KEYS.lidarrApiKey, patch.lidarrApiKey.trim(), now);
      }

      if (patch.lidarrQualityProfileId !== undefined) {
        const val =
          patch.lidarrQualityProfileId !== null && Number.isInteger(Number(patch.lidarrQualityProfileId))
            ? String(Number(patch.lidarrQualityProfileId))
            : '';
        this.setRaw(SETTING_KEYS.lidarrQualityProfileId, val, now);
      }

      if (patch.lidarrMetadataProfileId !== undefined) {
        const val =
          patch.lidarrMetadataProfileId !== null && Number.isInteger(Number(patch.lidarrMetadataProfileId))
            ? String(Number(patch.lidarrMetadataProfileId))
            : '';
        this.setRaw(SETTING_KEYS.lidarrMetadataProfileId, val, now);
      }

      if (patch.lidarrRootFolderPath !== undefined) {
        this.setRaw(SETTING_KEYS.lidarrRootFolderPath, patch.lidarrRootFolderPath.trim(), now);
      }
    });

    return this.getSettings();
  }

  setMachineId(machineId: string): void {
    const now = new Date().toISOString();
    this.setRaw(SETTING_KEYS.plexMachineId, machineId.trim(), now);
  }

  getOrCreateClientIdentifier(): string {
    const existing = this.getRaw(SETTING_KEYS.plexClientIdentifier);
    if (existing && existing.trim() !== '') {
      return existing.trim();
    }
    const generated = `plexbrainz-${crypto.randomUUID()}`;
    this.setRaw(SETTING_KEYS.plexClientIdentifier, generated, new Date().toISOString());
    return generated;
  }
}
