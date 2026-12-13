import { useEffect, useRef, useState, type FormEvent } from 'react';
import type {
  LidarrTestResult,
  PlexMusicSection,
  PlexServerResource,
  PlexTestResult,
  PublicSettings,
  UpdateSettingsPayload,
} from '../../../shared/types';
import {
  fetchPlexSections,
  pollPlexAuthPin,
  startPlexAuthPin,
  testLidarrConnection,
  testPlexConnection,
} from '../api';
import { AlertIcon, CheckCircleIcon, CloseIcon, EyeIcon, EyeOffIcon } from './Icons';
import { formatDiscoveryBiasLabel } from './ChainControlsPanel';

interface SettingsDialogProps {
  open: boolean;
  settings: PublicSettings | null;
  onClose: () => void;
  onSave: (payload: UpdateSettingsPayload) => Promise<void>;
}

const SYNC_INTERVAL_OPTIONS = [
  { value: 0, label: 'Manual only (disable auto-sync)' },
  { value: 15, label: 'Every 15 minutes' },
  { value: 30, label: 'Every 30 minutes' },
  { value: 60, label: 'Every 1 hour' },
  { value: 360, label: 'Every 6 hours' },
  { value: 720, label: 'Every 12 hours' },
  { value: 1440, label: 'Every 24 hours (daily)' },
  { value: 10080, label: 'Every 7 days (weekly)' },
];

function validateUrlField(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'Plex Server URL must begin with http:// or https://.';
    }
    return null;
  } catch {
    return 'Enter a valid Plex Server URL, such as http://192.168.1.10:32400.';
  }
}

export function SettingsDialog({ open, settings, onClose, onSave }: SettingsDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const plexUrlRef = useRef<HTMLInputElement>(null);

  const [plexUrl, setPlexUrl] = useState('');
  const [plexToken, setPlexToken] = useState('');
  const [plexMachineId, setPlexMachineId] = useState('');
  const [showPlexToken, setShowPlexToken] = useState(false);
  const [syncIntervalMinutes, setSyncIntervalMinutes] = useState(60);
  const [selectedSectionIds, setSelectedSectionIds] = useState<string[]>([]);
  const [defaultArtistCooldown, setDefaultArtistCooldown] = useState(2);
  const [defaultDiscoveryBias, setDefaultDiscoveryBias] = useState(0);
  const [defaultSimilarLimit, setDefaultSimilarLimit] = useState(100);

  const [sections, setSections] = useState<PlexMusicSection[]>([]);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<PlexTestResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [authPolling, setAuthPolling] = useState(false);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [oauthServers, setOauthServers] = useState<PlexServerResource[]>([]);
  const [selectedServerId, setSelectedServerId] = useState('');
  const authTimerRef = useRef<number | null>(null);

  const [lidarrUrl, setLidarrUrl] = useState('');
  const [lidarrApiKey, setLidarrApiKey] = useState('');
  const [lidarrQualityProfileId, setLidarrQualityProfileId] = useState<number | null>(null);
  const [lidarrMetadataProfileId, setLidarrMetadataProfileId] = useState<number | null>(null);
  const [lidarrRootFolderPath, setLidarrRootFolderPath] = useState('');
  const [testingLidarr, setTestingLidarr] = useState(false);
  const [lidarrTestResult, setLidarrTestResult] = useState<LidarrTestResult | null>(null);

  const stopAuthPolling = () => {
    if (authTimerRef.current !== null) {
      window.clearInterval(authTimerRef.current);
      authTimerRef.current = null;
    }
    setAuthPolling(false);
  };

  useEffect(() => {
    return () => {
      if (authTimerRef.current !== null) {
        window.clearInterval(authTimerRef.current);
        authTimerRef.current = null;
      }
    };
  }, []);

  // Sync open prop with native <dialog>.showModal() / .close()
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      if (!dialog.open) {
        dialog.showModal();
      }
      if (settings) {
        setPlexUrl(settings.plexUrl);
        setPlexToken('');
        setPlexMachineId(settings.plexMachineId);
        setShowPlexToken(false);
        setSyncIntervalMinutes(settings.syncIntervalMinutes);
        setSelectedSectionIds(settings.plexSectionIds);
        setDefaultArtistCooldown(settings.defaultArtistCooldown);
        setDefaultDiscoveryBias(settings.defaultDiscoveryBias);
        setDefaultSimilarLimit(settings.defaultSimilarLimit);
        setUrlError(null);
        setSaveError(null);
        setTestResult(null);
        setAuthError(null);
        setAuthUrl(null);
        setOauthServers([]);
        setSelectedServerId('');
        stopAuthPolling();

        setLidarrUrl(settings.lidarrUrl);
        setLidarrApiKey('');
        setLidarrQualityProfileId(settings.lidarrQualityProfileId);
        setLidarrMetadataProfileId(settings.lidarrMetadataProfileId);
        setLidarrRootFolderPath(settings.lidarrRootFolderPath);
        setLidarrTestResult(null);

        if (settings.plexUrl && settings.hasPlexToken) {
          void fetchPlexSections()
            .then((secs) => setSections(secs))
            .catch(() => {
              // User can click Test Connection to inspect errors explicitly
            });
        }
      }
    } else {
      stopAuthPolling();
      if (dialog.open) {
        dialog.close();
      }
    }
  }, [open, settings]);

  const handleStartPlexAuth = async () => {
    stopAuthPolling();
    setAuthError(null);
    setAuthUrl(null);
    setOauthServers([]);

    try {
      const pin = await startPlexAuthPin();
      setAuthUrl(pin.authUrl);
      setAuthPolling(true);
      window.open(pin.authUrl, 'plex-oauth', 'width=600,height=720');

      const startedAt = Date.now();
      authTimerRef.current = window.setInterval(() => {
        if (Date.now() - startedAt > 5 * 60 * 1000) {
          stopAuthPolling();
          setAuthError('Plex sign-in timed out. Please try again.');
          return;
        }
        void pollPlexAuthPin(pin.pinId)
          .then((poll) => {
            if (!poll.authorized) {
              if (poll.error) {
                stopAuthPolling();
                setAuthError(poll.error);
              }
              return;
            }
            stopAuthPolling();
            setAuthUrl(null);
            if (poll.authToken) {
              setPlexToken(poll.authToken);
            }
            const servers = poll.servers ?? [];
            setOauthServers(servers);
            if (servers.length > 0) {
              const first = servers[0]!;
              setSelectedServerId(first.machineIdentifier);
              setPlexMachineId(first.machineIdentifier);
              setPlexUrl(first.preferredUri);
              setUrlError(null);
              if (poll.authToken) {
                setTesting(true);
                void testPlexConnection({
                  plexUrl: first.preferredUri,
                  plexToken: poll.authToken,
                })
                  .then((res) => {
                    setTestResult(res);
                    if (res.ok && res.sections) {
                      setSections(res.sections);
                    }
                  })
                  .catch(() => {})
                  .finally(() => setTesting(false));
              }
            }
          })
          .catch((err) => {
            stopAuthPolling();
            setAuthError(err instanceof Error ? err.message : 'Failed to check Plex sign-in.');
          });
      }, 2000);
    } catch (err) {
      setAuthPolling(false);
      setAuthError(err instanceof Error ? err.message : 'Failed to start Plex sign-in.');
    }
  };

  const handleSelectOAuthServer = (machineId: string) => {
    setSelectedServerId(machineId);
    const server = oauthServers.find((s) => s.machineIdentifier === machineId);
    if (!server) return;
    setPlexMachineId(server.machineIdentifier);
    setPlexUrl(server.preferredUri);
    setUrlError(null);
  };

  const handleTestLidarr = async () => {
    setTestingLidarr(true);
    setLidarrTestResult(null);
    try {
      const result = await testLidarrConnection({
        lidarrUrl: lidarrUrl.trim() || undefined,
        lidarrApiKey: lidarrApiKey.trim() || undefined,
      });
      setLidarrTestResult(result);
      if (result.ok) {
        if (!lidarrQualityProfileId && result.qualityProfiles?.[0]) {
          setLidarrQualityProfileId(result.qualityProfiles[0].id);
        }
        if (!lidarrMetadataProfileId && result.metadataProfiles?.[0]) {
          setLidarrMetadataProfileId(result.metadataProfiles[0].id);
        }
        if (!lidarrRootFolderPath && result.rootFolders?.[0]) {
          setLidarrRootFolderPath(result.rootFolders[0].path);
        }
      }
    } catch (err) {
      setLidarrTestResult({
        ok: false,
        error: err instanceof Error ? err.message : 'Lidarr connection test failed',
      });
    } finally {
      setTestingLidarr(false);
    }
  };

  const handleToggleSection = (sectionKey: string) => {
    setSelectedSectionIds((prev) =>
      prev.includes(sectionKey) ? prev.filter((k) => k !== sectionKey) : [...prev, sectionKey],
    );
  };

  const handleTestPlex = async () => {
    const err = validateUrlField(plexUrl);
    setUrlError(err);
    if (err) {
      plexUrlRef.current?.focus();
      return;
    }

    setTesting(true);
    setTestResult(null);
    try {
      const result = await testPlexConnection({
        plexUrl: plexUrl.trim() || undefined,
        plexToken: plexToken.trim() || undefined,
      });
      setTestResult(result);
      if (result.ok && result.sections) {
        setSections(result.sections);
      }
    } catch (testErr) {
      setTestResult({
        ok: false,
        error: testErr instanceof Error ? testErr.message : 'Connection test failed',
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const nextUrlError = validateUrlField(plexUrl);
    setUrlError(nextUrlError);
    if (nextUrlError) {
      plexUrlRef.current?.focus();
      return;
    }

    setSaving(true);
    setSaveError(null);
    try {
      await onSave({
        plexUrl: plexUrl.trim(),
        plexToken: plexToken.trim() || undefined,
        plexMachineId: plexMachineId.trim() || undefined,
        plexSectionIds: selectedSectionIds,
        syncIntervalMinutes,
        defaultArtistCooldown,
        defaultDiscoveryBias,
        defaultSimilarLimit,
        lidarrUrl: lidarrUrl.trim(),
        lidarrApiKey: lidarrApiKey.trim() || undefined,
        lidarrQualityProfileId,
        lidarrMetadataProfileId,
        lidarrRootFolderPath: lidarrRootFolderPath.trim(),
      });
      onClose();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save settings');
    } finally {
      setSaving(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="plex-dialog"
      aria-labelledby="settings-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="dialog-inner">
        <div className="dialog-header">
          <h2 id="settings-dialog-title">PlexBrainz Settings</h2>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            aria-label="Close settings dialog"
            onClick={onClose}
          >
            <CloseIcon size={18} />
          </button>
        </div>

        <form
          id="settings-form"
          className="dialog-body form-stack"
          action="/api/settings"
          method="POST"
          aria-labelledby="settings-dialog-title"
          noValidate
          onSubmit={handleSubmit}
        >
          {saveError && (
            <div className="banner banner-error" role="alert">
              <div className="banner-body">
                <AlertIcon size={18} />
                <span>{saveError}</span>
              </div>
            </div>
          )}

          <div className="form-group">
            <label>Plex Account Sign-In</label>
            <span className="field-hint">
              Sign in with your Plex account to automatically discover your servers and fill in your
              token, or enter your server URL and token manually below.
            </span>
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
              <button
                type="button"
                className="btn btn-primary"
                disabled={authPolling}
                onClick={() => void handleStartPlexAuth()}
              >
                {authPolling ? 'Waiting for Plex Sign-In…' : 'Sign in with Plex'}
              </button>
              {authPolling && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => {
                    stopAuthPolling();
                    setAuthUrl(null);
                  }}
                >
                  Cancel Sign-In
                </button>
              )}
              {authUrl && authPolling && (
                <a
                  href={authUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="field-hint"
                  style={{ textDecoration: 'underline' }}
                >
                  Open Plex sign-in page
                </a>
              )}
            </div>
            {authError && (
              <p className="field-error" role="alert">
                <AlertIcon size={15} />
                <span>{authError}</span>
              </p>
            )}
            {oauthServers.length > 0 && (
              <div className="form-stack" style={{ marginTop: '0.65rem' }}>
                <div className="form-group">
                  <label htmlFor="settings-oauth-server">Discovered Plex Server</label>
                  <select
                    id="settings-oauth-server"
                    value={selectedServerId}
                    onChange={(e) => handleSelectOAuthServer(e.target.value)}
                  >
                    {oauthServers.map((srv) => (
                      <option key={srv.machineIdentifier} value={srv.machineIdentifier}>
                        {srv.name} ({srv.owned ? 'Owned' : 'Shared'}) — {srv.preferredUri}
                      </option>
                    ))}
                  </select>
                </div>
                {(() => {
                  const activeServer = oauthServers.find(
                    (s) => s.machineIdentifier === selectedServerId,
                  );
                  if (!activeServer || activeServer.connections.length <= 1) return null;
                  return (
                    <div className="form-group">
                      <label htmlFor="settings-oauth-connection">Server Connection URI</label>
                      <select
                        id="settings-oauth-connection"
                        value={plexUrl}
                        onChange={(e) => {
                          setPlexUrl(e.target.value);
                          setUrlError(null);
                        }}
                      >
                        {activeServer.connections.map((conn) => (
                          <option key={conn.uri} value={conn.uri}>
                            {conn.uri} ({conn.local ? 'Local' : conn.relay ? 'Relay' : 'Remote'})
                          </option>
                        ))}
                      </select>
                    </div>
                  );
                })()}
              </div>
            )}
          </div>

          <div className="form-group">
            <label htmlFor="settings-plex-url">Plex Server URL</label>
            <span id="plex-url-hint" className="field-hint">
              Include protocol and port, e.g. http://192.168.1.10:32400
            </span>
            <input
              ref={plexUrlRef}
              id="settings-plex-url"
              name="plexUrl"
              type="url"
              value={plexUrl}
              aria-invalid={urlError ? 'true' : undefined}
              aria-describedby={urlError ? 'plex-url-hint plex-url-error' : 'plex-url-hint'}
              onChange={(e) => {
                setPlexUrl(e.target.value);
                if (urlError) {
                  setUrlError(validateUrlField(e.target.value));
                }
              }}
              onBlur={(e) => setUrlError(validateUrlField(e.target.value))}
              placeholder="http://127.0.0.1:32400"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              enterKeyHint="next"
            />
            {urlError && (
              <p id="plex-url-error" className="field-error" role="alert">
                <AlertIcon size={15} />
                <span>{urlError}</span>
              </p>
            )}
          </div>

          <div className="form-group">
            <label htmlFor="settings-plex-token">
              Plex Token (X-Plex-Token){' '}
              {settings?.hasPlexToken && (
                <span className="badge badge-synced" style={{ marginInlineStart: '0.4rem' }}>
                  <CheckCircleIcon size={11} />
                  <span>Saved</span>
                </span>
              )}
            </label>
            <span id="plex-token-hint" className="field-hint">
              {settings?.hasPlexToken
                ? 'Leave blank to keep your saved Plex token, or paste a new token to replace it.'
                : 'Paste your X-Plex-Token from Plex Media Server.'}
            </span>
            <div className="input-with-action">
              <input
                id="settings-plex-token"
                name="plexToken"
                type={showPlexToken ? 'text' : 'password'}
                value={plexToken}
                onChange={(e) => setPlexToken(e.target.value)}
                aria-describedby="plex-token-hint"
                placeholder={settings?.hasPlexToken ? '•••••••••••• (saved)' : 'Enter X-Plex-Token'}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                enterKeyHint="next"
              />
              <button
                type="button"
                className="btn btn-icon"
                aria-pressed={showPlexToken}
                aria-label={showPlexToken ? 'Hide Plex token' : 'Show Plex token'}
                onClick={() => setShowPlexToken((prev) => !prev)}
              >
                {showPlexToken ? <EyeOffIcon size={16} /> : <EyeIcon size={16} />}
              </button>
            </div>
          </div>

          <div>
            <button
              type="button"
              className="btn"
              disabled={testing}
              onClick={() => void handleTestPlex()}
            >
              {testing ? 'Testing Connection…' : 'Test Plex Connection & Load Libraries'}
            </button>

            {testResult && (
              <div
                className={`banner ${testResult.ok ? 'banner-success' : 'banner-error'}`}
                style={{ marginTop: '0.75rem' }}
                role={testResult.ok ? 'status' : 'alert'}
              >
                <div className="banner-body">
                  {testResult.ok ? <CheckCircleIcon size={18} /> : <AlertIcon size={18} />}
                  <span>
                    {testResult.ok
                      ? `Connected to "${testResult.friendlyName}" (Plex v${testResult.version}) — found ${testResult.sections?.length ?? 0} music ${testResult.sections?.length === 1 ? 'library' : 'libraries'}.`
                      : testResult.error}
                  </span>
                </div>
              </div>
            )}
          </div>

          <fieldset>
            <legend>Music Library Sections</legend>
            <p className="field-hint">
              Select specific Plex music libraries to cache locally, or leave all unchecked to sync
              every music library automatically.
            </p>
            {sections.length === 0 ? (
              <p className="field-hint" style={{ marginTop: '0.5rem' }}>
                Click "Test Plex Connection &amp; Load Libraries" to inspect available Plex music
                sections.
                {selectedSectionIds.length > 0 &&
                  ` Currently configured section IDs: ${selectedSectionIds.join(', ')}.`}
              </p>
            ) : (
              <div className="checkbox-group">
                {sections.map((section) => {
                  const checkboxId = `plex-section-${section.key}`;
                  return (
                    <div key={section.key} className="checkbox-row">
                      <input
                        id={checkboxId}
                        name="plexSectionIds"
                        type="checkbox"
                        value={section.key}
                        checked={selectedSectionIds.includes(section.key)}
                        onChange={() => handleToggleSection(section.key)}
                      />
                      <label htmlFor={checkboxId}>
                        {section.title} (Section #{section.key})
                      </label>
                    </div>
                  );
                })}
              </div>
            )}
          </fieldset>

          <div className="form-group">
            <label htmlFor="settings-sync-interval">Automatic Plex Library Sync Interval</label>
            <span id="sync-interval-hint" className="field-hint">
              Refreshes your local SQLite music database in the background to minimize Plex API
              calls.
            </span>
            <select
              id="settings-sync-interval"
              name="syncIntervalMinutes"
              value={String(syncIntervalMinutes)}
              aria-describedby="sync-interval-hint"
              onChange={(e) => setSyncIntervalMinutes(Number(e.target.value))}
            >
              {SYNC_INTERVAL_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <fieldset>
            <legend>Default Chaining Controls</legend>
            <p className="field-hint" style={{ marginBottom: '0.65rem' }}>
              Used as the starting values when building or continuing playlists. You can still
              override them per run.
            </p>
            <div className="chain-controls-grid">
              <div className="form-group">
                <label htmlFor="settings-default-cooldown">Artist cooldown (hops)</label>
                <input
                  id="settings-default-cooldown"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={20}
                  step={1}
                  value={defaultArtistCooldown}
                  onChange={(e) => {
                    const parsed = Math.floor(Number(e.target.value));
                    if (Number.isFinite(parsed)) {
                      setDefaultArtistCooldown(Math.min(20, Math.max(0, parsed)));
                    }
                  }}
                />
              </div>

              <div className="form-group">
                <label htmlFor="settings-default-similar-limit">Candidates per hop</label>
                <input
                  id="settings-default-similar-limit"
                  type="number"
                  inputMode="numeric"
                  min={20}
                  max={200}
                  step={20}
                  value={defaultSimilarLimit}
                  onChange={(e) => {
                    const parsed = Math.floor(Number(e.target.value));
                    if (Number.isFinite(parsed)) {
                      setDefaultSimilarLimit(Math.min(200, Math.max(20, parsed)));
                    }
                  }}
                />
              </div>
            </div>

            <div className="form-group" style={{ marginTop: '0.5rem' }}>
              <div className="slider-header">
                <label htmlFor="settings-default-bias">Default discovery bias</label>
                <span className="field-hint" style={{ fontWeight: 500 }}>
                  {formatDiscoveryBiasLabel(defaultDiscoveryBias)}
                </span>
              </div>
              <input
                id="settings-default-bias"
                className="chain-range-slider"
                type="range"
                min={0}
                max={100}
                step={25}
                value={Math.round(defaultDiscoveryBias * 100)}
                aria-valuetext={formatDiscoveryBiasLabel(defaultDiscoveryBias)}
                onChange={(e) => {
                  const pct = Number(e.target.value);
                  if (Number.isFinite(pct)) {
                    setDefaultDiscoveryBias(Math.min(1, Math.max(0, pct / 100)));
                  }
                }}
              />
            </div>
          </fieldset>

          <fieldset>
            <legend>Lidarr Integration (Optional)</legend>
            <p className="field-hint" style={{ marginBottom: '0.65rem' }}>
              Connect Lidarr to add albums for missing ListenBrainz recommendations directly from
              the Missing Matches panel.
            </p>
            <div className="form-stack">
              <div className="form-group">
                <label htmlFor="settings-lidarr-url">Lidarr URL</label>
                <input
                  id="settings-lidarr-url"
                  type="url"
                  value={lidarrUrl}
                  onChange={(e) => setLidarrUrl(e.target.value)}
                  placeholder="http://192.168.1.10:8686"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
              </div>

              <div className="form-group">
                <label htmlFor="settings-lidarr-api-key">
                  Lidarr API Key{' '}
                  {settings?.hasLidarrApiKey && (
                    <span className="badge badge-synced" style={{ marginInlineStart: '0.4rem' }}>
                      <CheckCircleIcon size={11} />
                      <span>Saved</span>
                    </span>
                  )}
                </label>
                <input
                  id="settings-lidarr-api-key"
                  type="password"
                  value={lidarrApiKey}
                  onChange={(e) => setLidarrApiKey(e.target.value)}
                  placeholder={settings?.hasLidarrApiKey ? '•••••••••••• (saved)' : 'Enter Lidarr API Key'}
                  autoComplete="off"
                />
              </div>

              <div>
                <button
                  type="button"
                  className="btn"
                  disabled={testingLidarr}
                  onClick={() => void handleTestLidarr()}
                >
                  {testingLidarr ? 'Testing Lidarr…' : 'Test Lidarr Connection'}
                </button>
                {lidarrTestResult && (
                  <div
                    className={`banner ${lidarrTestResult.ok ? 'banner-success' : 'banner-error'}`}
                    style={{ marginTop: '0.65rem' }}
                    role={lidarrTestResult.ok ? 'status' : 'alert'}
                  >
                    <div className="banner-body">
                      {lidarrTestResult.ok ? <CheckCircleIcon size={18} /> : <AlertIcon size={18} />}
                      <span>
                        {lidarrTestResult.ok
                          ? `Connected to Lidarr v${lidarrTestResult.version ?? 'unknown'}.`
                          : lidarrTestResult.error}
                      </span>
                    </div>
                  </div>
                )}
              </div>

              {lidarrTestResult?.ok && (
                <div className="chain-controls-grid">
                  {lidarrTestResult.qualityProfiles && lidarrTestResult.qualityProfiles.length > 0 && (
                    <div className="form-group">
                      <label htmlFor="settings-lidarr-quality">Quality Profile</label>
                      <select
                        id="settings-lidarr-quality"
                        value={lidarrQualityProfileId ?? ''}
                        onChange={(e) =>
                          setLidarrQualityProfileId(e.target.value ? Number(e.target.value) : null)
                        }
                      >
                        {lidarrTestResult.qualityProfiles.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  {lidarrTestResult.metadataProfiles && lidarrTestResult.metadataProfiles.length > 0 && (
                    <div className="form-group">
                      <label htmlFor="settings-lidarr-metadata">Metadata Profile</label>
                      <select
                        id="settings-lidarr-metadata"
                        value={lidarrMetadataProfileId ?? ''}
                        onChange={(e) =>
                          setLidarrMetadataProfileId(e.target.value ? Number(e.target.value) : null)
                        }
                      >
                        {lidarrTestResult.metadataProfiles.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  {lidarrTestResult.rootFolders && lidarrTestResult.rootFolders.length > 0 && (
                    <div className="form-group">
                      <label htmlFor="settings-lidarr-root">Root Folder</label>
                      <select
                        id="settings-lidarr-root"
                        value={lidarrRootFolderPath}
                        onChange={(e) => setLidarrRootFolderPath(e.target.value)}
                      >
                        {lidarrTestResult.rootFolders.map((r) => (
                          <option key={r.id} value={r.path}>
                            {r.path}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
              )}
            </div>
          </fieldset>
        </form>

        <div className="dialog-footer">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            form="settings-form"
            className="btn btn-primary"
            disabled={saving}
          >
            {saving ? 'Saving Settings…' : 'Save Settings'}
          </button>
        </div>
      </div>
    </dialog>
  );
}
