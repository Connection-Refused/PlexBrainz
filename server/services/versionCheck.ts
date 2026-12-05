import fs from 'node:fs';
import path from 'node:path';
import type { AppVersionInfo } from '../../shared/types.js';
import type { FetchLike } from './plexClient.js';

const DEFAULT_REPO = 'Connection-Refused/PlexBrainz';
const DEFAULT_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const ERROR_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

export function readPackageVersion(): string {
  const candidates = [
    path.resolve(process.cwd(), 'package.json'),
    path.resolve(import.meta.dirname, '../../package.json'),
    path.resolve(import.meta.dirname, '../../../package.json'),
  ];
  for (const candidate of candidates) {
    try {
      const raw = fs.readFileSync(candidate, 'utf8');
      const parsed = JSON.parse(raw) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim().replace(/^v/i, '');
      }
    } catch {
      // Try next candidate
    }
  }
  return '0.0.0';
}

export function readAppBranch(envBranch: string | undefined = process.env.APP_BRANCH): string {
  if (typeof envBranch === 'string' && envBranch.trim()) {
    return envBranch.trim();
  }

  const candidates = [
    path.resolve(process.cwd(), '.git/HEAD'),
    path.resolve(import.meta.dirname, '../../.git/HEAD'),
    path.resolve(import.meta.dirname, '../../../.git/HEAD'),
  ];
  for (const candidate of candidates) {
    try {
      const raw = fs.readFileSync(candidate, 'utf8').trim();
      const prefix = 'ref: refs/heads/';
      if (raw.startsWith(prefix)) {
        const branch = raw.slice(prefix.length).trim();
        if (branch) return branch;
      }
    } catch {
      // Try next candidate
    }
  }

  return 'main';
}

export function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/i, '');
}

/**
 * Compares two semver strings (`a` vs `b`), returning -1, 0, or 1.
 */
export function compareSemver(a: string, b: string): number {
  const parse = (v: string): [number, number, number] => {
    const core = normalizeVersion(v).split('-')[0] ?? '';
    const parts = core.split('.').map((n) => {
      const parsed = Number.parseInt(n, 10);
      return Number.isFinite(parsed) ? parsed : 0;
    });
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
  };

  const [aMaj, aMin, aPatch] = parse(a);
  const [bMaj, bMin, bPatch] = parse(b);

  if (aMaj !== bMaj) return aMaj < bMaj ? -1 : 1;
  if (aMin !== bMin) return aMin < bMin ? -1 : 1;
  if (aPatch !== bPatch) return aPatch < bPatch ? -1 : 1;
  return 0;
}

export interface VersionCheckOptions {
  fetchFn?: FetchLike;
  currentVersion?: string;
  branch?: string;
  repo?: string;
  cacheTtlMs?: number;
}

export class VersionCheckService {
  private readonly fetchFn: FetchLike;
  private readonly currentVersion: string;
  private readonly branch: string;
  private readonly repo: string;
  private readonly cacheTtlMs: number;
  private cached: { info: AppVersionInfo; expiresAt: number } | null = null;

  constructor(options: VersionCheckOptions = {}) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.currentVersion = normalizeVersion(options.currentVersion ?? readPackageVersion());
    this.branch = options.branch?.trim() || readAppBranch();
    this.repo = options.repo ?? DEFAULT_REPO;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  }

  getCurrentVersion(): string {
    return this.currentVersion;
  }

  getBranch(): string {
    return this.branch;
  }

  async getVersionInfo(): Promise<AppVersionInfo> {
    const now = Date.now();
    if (this.cached && now < this.cached.expiresAt) {
      return this.cached.info;
    }

    const checkedAt = new Date(now).toISOString();
    const url = `https://api.github.com/repos/${this.repo}/releases/latest`;

    try {
      const response = await this.fetchFn(url, {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `PlexBrainz/${this.currentVersion}`,
        },
        signal: AbortSignal.timeout(5000),
      });

      if (!response.ok) {
        throw new Error(`GitHub API returned HTTP ${response.status}`);
      }

      const data = (await response.json()) as { tag_name?: unknown; html_url?: unknown };
      const tagRaw = typeof data.tag_name === 'string' ? data.tag_name : '';
      const latestVersion = normalizeVersion(tagRaw);
      if (!latestVersion) {
        throw new Error('GitHub release response did not include a tag_name');
      }

      const releaseUrl =
        typeof data.html_url === 'string' && data.html_url.trim()
          ? data.html_url.trim()
          : `https://github.com/${this.repo}/releases/tag/${encodeURIComponent(tagRaw)}`;

      const info: AppVersionInfo = {
        currentVersion: this.currentVersion,
        branch: this.branch,
        latestVersion,
        updateAvailable: compareSemver(this.currentVersion, latestVersion) < 0,
        releaseUrl,
        checkedAt,
      };
      this.cached = { info, expiresAt: now + this.cacheTtlMs };
      return info;
    } catch (err) {
      const info: AppVersionInfo = {
        currentVersion: this.currentVersion,
        branch: this.branch,
        latestVersion: null,
        updateAvailable: false,
        releaseUrl: null,
        checkedAt,
        error: err instanceof Error ? err.message : String(err),
      };
      this.cached = { info, expiresAt: now + Math.min(this.cacheTtlMs, ERROR_CACHE_TTL_MS) };
      return info;
    }
  }
}
