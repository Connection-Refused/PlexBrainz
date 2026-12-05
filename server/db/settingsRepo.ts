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
  plexSectionIds: 'plex_section_ids',
  lastfmApiKey: 'lastfm_api_key',
  syncIntervalMinutes: 'sync_interval_minutes',
} as const;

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
    const lastfmApiKeyRaw = this.getRaw(SETTING_KEYS.lastfmApiKey);
    const syncIntervalRaw = this.getRaw(SETTING_KEYS.syncIntervalMinutes);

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
      lastfmApiKey: lastfmApiKeyRaw !== null ? lastfmApiKeyRaw : this.envDefaults.lastfmApiKey,
      syncIntervalMinutes:
        syncIntervalRaw !== null
          ? parseSyncInterval(syncIntervalRaw, this.envDefaults.syncIntervalMinutes)
          : this.envDefaults.syncIntervalMinutes,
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
        if (normalized !== existingUrl) {
          this.setRaw(SETTING_KEYS.plexMachineId, '', now);
        }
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

      if (patch.clearLastfmApiKey) {
        this.setRaw(SETTING_KEYS.lastfmApiKey, '', now);
      } else if (patch.lastfmApiKey !== undefined && patch.lastfmApiKey.trim() !== '') {
        this.setRaw(SETTING_KEYS.lastfmApiKey, patch.lastfmApiKey.trim(), now);
      }

      if (patch.syncIntervalMinutes !== undefined) {
        const interval = Math.max(0, Math.floor(Number(patch.syncIntervalMinutes)));
        if (Number.isFinite(interval)) {
          this.setRaw(SETTING_KEYS.syncIntervalMinutes, String(interval), now);
        }
      }
    });

    return this.getSettings();
  }

  setMachineId(machineId: string): void {
    const now = new Date().toISOString();
    this.setRaw(SETTING_KEYS.plexMachineId, machineId.trim(), now);
  }
}
