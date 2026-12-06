import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { compareSemver, readAppBranch, VersionCheckService } from '../server/services/versionCheck.js';

describe('VersionCheckService', () => {
  it('compares semver versions accurately', () => {
    assert.equal(compareSemver('1.0.1', '1.0.1'), 0);
    assert.equal(compareSemver('v1.0.1', '1.0.2'), -1);
    assert.equal(compareSemver('1.1.0', 'v1.0.9'), 1);
    assert.equal(compareSemver('2.0.0', '1.99.99'), 1);
  });

  it('reports updateAvailable when GitHub latest release is newer and caches result', async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          tag_name: 'v1.2.0',
          html_url: 'https://github.com/Connection-Refused/PlexBrainz/releases/tag/v1.2.0',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const service = new VersionCheckService({
      fetchFn: mockFetch,
      currentVersion: '1.0.1',
      cacheTtlMs: 60_000,
    });

    const first = await service.getVersionInfo();
    assert.equal(first.currentVersion, '1.0.1');
    assert.equal(first.latestVersion, '1.2.0');
    assert.equal(first.updateAvailable, true);
    assert.equal(
      first.releaseUrl,
      'https://github.com/Connection-Refused/PlexBrainz/releases/tag/v1.2.0',
    );

    const second = await service.getVersionInfo();
    assert.equal(second.latestVersion, '1.2.0');
    assert.equal(calls, 1);
  });

  it('reports up to date when running the latest release', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v1.0.1',
          html_url: 'https://github.com/Connection-Refused/PlexBrainz/releases/tag/v1.0.1',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    const service = new VersionCheckService({
      fetchFn: mockFetch,
      currentVersion: '1.0.1',
    });

    const info = await service.getVersionInfo();
    assert.equal(info.updateAvailable, false);
    assert.equal(info.latestVersion, '1.0.1');
  });

  it('handles GitHub API errors gracefully without throwing', async () => {
    const mockFetch: typeof fetch = async () => {
      throw new Error('Network unreachable');
    };

    const service = new VersionCheckService({
      fetchFn: mockFetch,
      currentVersion: '1.0.1',
    });

    const info = await service.getVersionInfo();
    assert.equal(info.currentVersion, '1.0.1');
    assert.equal(info.latestVersion, null);
    assert.equal(info.updateAvailable, false);
    assert.ok(info.error?.includes('Network unreachable'));
    assert.ok(info.branch);
  });

  it('includes configured or detected branch in version info', async () => {
    assert.equal(readAppBranch('develop'), 'develop');
    assert.equal(readAppBranch('  main  '), 'main');

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v1.2.0',
          html_url: 'https://github.com/Connection-Refused/PlexBrainz/releases/tag/v1.2.0',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    const devService = new VersionCheckService({
      fetchFn: mockFetch,
      currentVersion: '1.2.0',
      branch: 'develop',
    });
    const devInfo = await devService.getVersionInfo();
    assert.equal(devInfo.branch, 'develop');

    const mainService = new VersionCheckService({
      fetchFn: mockFetch,
      currentVersion: '1.2.0',
      branch: 'main',
    });
    const mainInfo = await mainService.getVersionInfo();
    assert.equal(mainInfo.branch, 'main');
  });
});
