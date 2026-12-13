import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AppVersionInfo,
  ChainStepEvent,
  ContinueChainRequest,
  GeneratePlaylistRequest,
  LibraryFilterOptions,
  LibraryStatus,
  PlaylistDetail,
  PlaylistSummary,
  PublicSettings,
  UpdatePlaylistScheduleRequest,
  UpdateSettingsPayload,
} from '../../shared/types';
import {
  ApiError,
  addTrackToPlaylistApi,
  continuePlaylistStream,
  deletePlaylistApi,
  fetchAppVersion,
  fetchLibraryFilterOptions,
  fetchLibraryStatus,
  fetchPlaylistDetail,
  fetchPlaylists,
  fetchSettings,
  generatePlaylistStream,
  importPlexPlaylistApi,
  importPlexPlaylistsBatchApi,
  pullPlexPlaylistApi,
  removeTrackFromPlaylistApi,
  renamePlaylistApi,
  reorderPlaylistTracksApi,
  runPlaylistScheduleNow,
  saveSettings,
  swapPlaylistTrackApi,
  syncLibraryNow,
  updatePlaylistSchedule,
  syncPlaylistToPlexApi,
} from './api';
import { ChainProgress } from './components/ChainProgress';
import { Header } from './components/Header';
import { AlertIcon, CheckCircleIcon } from './components/Icons';
import { DeletePlaylistDialog } from './components/DeletePlaylistDialog';
import { ImportPlexPlaylistDialog } from './components/ImportPlexPlaylistDialog';
import { LiveAnnouncer } from './components/LiveAnnouncer';
import { PlaylistEditor } from './components/PlaylistEditor';
import { PlaylistSidebar } from './components/PlaylistSidebar';
import { SeedSearch } from './components/SeedSearch';
import { SettingsDialog } from './components/SettingsDialog';
import { LogsDialog } from './components/LogsDialog';

interface FeedbackBanner {
  kind: 'success' | 'error';
  message: string;
}

export function App() {
  const [settings, setSettings] = useState<PublicSettings | null>(null);
  const [libraryStatus, setLibraryStatus] = useState<LibraryStatus | null>(null);
  const [filterOptions, setFilterOptions] = useState<LibraryFilterOptions | null>(null);
  const [versionInfo, setVersionInfo] = useState<AppVersionInfo | null>(null);
  const [playlists, setPlaylists] = useState<PlaylistSummary[]>([]);
  const [activePlaylist, setActivePlaylist] = useState<PlaylistDetail | null>(null);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [playlistToDelete, setPlaylistToDelete] = useState<PlaylistSummary | null>(null);
  const [syncingLibrary, setSyncingLibrary] = useState(false);
  const [syncingPlaylist, setSyncingPlaylist] = useState(false);
  const [pullingPlaylist, setPullingPlaylist] = useState(false);

  const [building, setBuilding] = useState(false);
  const [buildTarget, setBuildTarget] = useState(20);
  const [buildCurrent, setBuildCurrent] = useState(0);
  const [buildEvents, setBuildEvents] = useState<ChainStepEvent[]>([]);
  const buildAbortRef = useRef<AbortController | null>(null);

  const [banner, setBanner] = useState<FeedbackBanner | null>(null);
  const [politeAnnouncement, setPoliteAnnouncement] = useState('');
  const [assertiveAnnouncement, setAssertiveAnnouncement] = useState('');

  const announcePolite = useCallback((msg: string) => {
    setPoliteAnnouncement('');
    setTimeout(() => setPoliteAnnouncement(msg), 50);
  }, []);

  const announceError = useCallback((msg: string) => {
    setBanner({ kind: 'error', message: msg });
    setAssertiveAnnouncement('');
    setTimeout(() => setAssertiveAnnouncement(msg), 50);
  }, []);

  const announceSuccess = useCallback(
    (msg: string) => {
      setBanner({ kind: 'success', message: msg });
      announcePolite(msg);
    },
    [announcePolite],
  );

  const refreshInitialData = useCallback(async () => {
    try {
      const [loadedSettings, loadedStatus, loadedPlaylists, loadedVersion, loadedFilters] =
        await Promise.all([
          fetchSettings(),
          fetchLibraryStatus(),
          fetchPlaylists(),
          fetchAppVersion().catch(() => null),
          fetchLibraryFilterOptions().catch(() => null),
        ]);
      setSettings(loadedSettings);
      setLibraryStatus(loadedStatus);
      setPlaylists(loadedPlaylists);
      if (loadedVersion) {
        setVersionInfo(loadedVersion);
      }
      if (loadedFilters) {
        setFilterOptions(loadedFilters);
      }
    } catch (err) {
      announceError(err instanceof Error ? err.message : 'Failed to load PlexBrainz state.');
    }
  }, [announceError]);

  useEffect(() => {
    void refreshInitialData();
  }, [refreshInitialData]);

  // Keep page <title> descriptive per SPA accessibility guidance
  useEffect(() => {
    if (activePlaylist) {
      document.title = `${activePlaylist.name} | PlexBrainz`;
    } else if (building) {
      document.title = `Building Playlist (${buildCurrent}/${buildTarget}) | PlexBrainz`;
    } else {
      document.title = 'Build Playlist | PlexBrainz';
    }
  }, [activePlaylist, building, buildCurrent, buildTarget]);

  const handleSaveSettings = async (payload: UpdateSettingsPayload) => {
    const res = await saveSettings(payload);
    setSettings(res.settings);
    setLibraryStatus(res.libraryStatus);
    announceSuccess('Settings saved.');
  };

  const handleSyncLibrary = async () => {
    setSyncingLibrary(true);
    setBanner(null);
    try {
      const res = await syncLibraryNow();
      setLibraryStatus(res.status);
      const refreshedFilters = await fetchLibraryFilterOptions().catch(() => null);
      if (refreshedFilters) {
        setFilterOptions(refreshedFilters);
      }
      announceSuccess(
        `Plex library synced: ${res.run.tracksSynced.toLocaleString()} tracks cached` +
          (res.run.tracksRemoved > 0 ? ` (${res.run.tracksRemoved} stale removed).` : '.'),
      );
    } catch (err) {
      announceError(err instanceof Error ? err.message : 'Library sync failed.');
      try {
        setLibraryStatus(await fetchLibraryStatus());
      } catch {
        // Ignore secondary status refresh error
      }
    } finally {
      setSyncingLibrary(false);
    }
  };

  const handleSelectPlaylist = async (id: number) => {
    setBanner(null);
    try {
      const detail = await fetchPlaylistDetail(id);
      setActivePlaylist(detail);
    } catch (err) {
      announceError(err instanceof Error ? err.message : 'Failed to load playlist.');
    }
  };

  const handleConfirmDeletePlaylist = async (
    playlist: PlaylistSummary,
    deleteFromPlex: boolean,
  ) => {
    const res = await deletePlaylistApi(playlist.id, deleteFromPlex);
    setPlaylists((prev) => prev.filter((p) => p.id !== playlist.id));
    if (activePlaylist?.id === playlist.id) {
      setActivePlaylist(null);
    }
    if (res.deletedFromPlex) {
      announceSuccess(`Deleted "${playlist.name}" from PlexBrainz and Plex.`);
    } else if (deleteFromPlex && playlist.plexPlaylistId) {
      announceSuccess(
        `Deleted local playlist "${playlist.name}" (it was already missing on Plex).`,
      );
    } else {
      announceSuccess(`Deleted local playlist "${playlist.name}".`);
    }
  };

  const handleGeneratePlaylist = async (params: GeneratePlaylistRequest) => {
    buildAbortRef.current?.abort();
    const controller = new AbortController();
    buildAbortRef.current = controller;

    setBuilding(true);
    setBuildTarget(params.limit);
    setBuildCurrent(0);
    setBuildEvents([]);
    setActivePlaylist(null);
    setBanner(null);

    try {
      const result = await generatePlaylistStream(
        params,
        (event) => {
          setBuildCurrent(event.currentCount);
          setBuildEvents((prev) => [...prev, event]);
        },
        controller.signal,
      );

      setActivePlaylist(result.playlist);
      setPlaylists(await fetchPlaylists());

      if (result.stopReason === 'dead_end') {
        announceSuccess(
          `Built "${result.playlist.name}" with ${result.playlist.tracks.length} tracks (reached end of local ListenBrainz matches).`,
        );
      } else if (result.stopReason === 'cancelled') {
        announceSuccess(
          `Stopped early and saved "${result.playlist.name}" with ${result.playlist.tracks.length} tracks locally.`,
        );
      } else {
        announceSuccess(
          `Built "${result.playlist.name}" with ${result.playlist.tracks.length} tracks! Review and sync to Plex when ready.`,
        );
      }
    } catch (err) {
      if (controller.signal.aborted) {
        const refreshed = await fetchPlaylists().catch(() => playlists);
        setPlaylists(refreshed);
        if (refreshed.length > 0 && refreshed[0]) {
          const latest = await fetchPlaylistDetail(refreshed[0].id).catch(() => null);
          if (latest) setActivePlaylist(latest);
        }
        announceSuccess('Chaining stopped. Partial playlist saved locally.');
      } else {
        announceError(err instanceof Error ? err.message : 'Failed to build playlist.');
        const refreshed = await fetchPlaylists().catch(() => null);
        if (refreshed) setPlaylists(refreshed);
      }
    } finally {
      setBuilding(false);
      buildAbortRef.current = null;
    }
  };

  const handleCancelBuild = () => {
    buildAbortRef.current?.abort();
  };

  const handleContinueChain = async (params: ContinueChainRequest) => {
    if (!activePlaylist) return;
    const playlistId = activePlaylist.id;
    const initialCount = activePlaylist.tracks.length;
    const expectedTarget =
      params.targetLimit ?? initialCount + (params.additionalTracks ?? 10);

    buildAbortRef.current?.abort();
    const controller = new AbortController();
    buildAbortRef.current = controller;

    setBuilding(true);
    setBuildTarget(expectedTarget);
    setBuildCurrent(initialCount);
    setBuildEvents([]);
    setBanner(null);

    try {
      const result = await continuePlaylistStream(
        playlistId,
        params,
        (event) => {
          setBuildCurrent(event.currentCount);
          setBuildEvents((prev) => [...prev, event]);
        },
        controller.signal,
      );

      await refreshSidebarLists(result.playlist);

      if (result.stopReason === 'dead_end') {
        announceSuccess(
          `Continued "${result.playlist.name}" to ${result.playlist.tracks.length} tracks (reached end of local ListenBrainz matches).`,
        );
      } else if (result.stopReason === 'cancelled') {
        announceSuccess(
          `Stopped early and saved "${result.playlist.name}" with ${result.playlist.tracks.length} tracks locally.`,
        );
      } else {
        announceSuccess(
          `Continued "${result.playlist.name}" to ${result.playlist.tracks.length} tracks!`,
        );
      }
    } catch (err) {
      if (controller.signal.aborted) {
        const refreshedDetail = await fetchPlaylistDetail(playlistId).catch(() => null);
        if (refreshedDetail) setActivePlaylist(refreshedDetail);
        const refreshed = await fetchPlaylists().catch(() => null);
        if (refreshed) setPlaylists(refreshed);
        announceSuccess('Chaining stopped. Partial playlist saved locally.');
      } else {
        announceError(err instanceof Error ? err.message : 'Failed to continue playlist chain.');
        const refreshedDetail = await fetchPlaylistDetail(playlistId).catch(() => null);
        if (refreshedDetail) setActivePlaylist(refreshedDetail);
        const refreshed = await fetchPlaylists().catch(() => null);
        if (refreshed) setPlaylists(refreshed);
      }
    } finally {
      setBuilding(false);
      buildAbortRef.current = null;
    }
  };

  const refreshSidebarLists = async (updated: PlaylistDetail) => {
    setActivePlaylist(updated);
    const list = await fetchPlaylists();
    setPlaylists(list);
  };

  const handleRenamePlaylist = async (name: string) => {
    if (!activePlaylist) return;
    const updated = await renamePlaylistApi(activePlaylist.id, name);
    await refreshSidebarLists(updated);
    announceSuccess(`Renamed playlist to "${updated.name}".`);
  };

  const handleMoveTrack = async (index: number, direction: -1 | 1) => {
    if (!activePlaylist) return;
    const target = index + direction;
    if (target < 0 || target >= activePlaylist.tracks.length) return;
    const nextOrder = activePlaylist.tracks.map((t) => t.id);
    const moved = nextOrder[index]!;
    nextOrder[index] = nextOrder[target]!;
    nextOrder[target] = moved;

    try {
      const updated = await reorderPlaylistTracksApi(activePlaylist.id, nextOrder);
      await refreshSidebarLists(updated);
      announcePolite(`Moved track to position ${target + 1}.`);
    } catch (err) {
      announceError(err instanceof Error ? err.message : 'Failed to reorder track.');
    }
  };

  const handleRemoveTrack = async (trackId: number) => {
    if (!activePlaylist) return;
    try {
      const updated = await removeTrackFromPlaylistApi(activePlaylist.id, trackId);
      await refreshSidebarLists(updated);
      announcePolite('Removed track from playlist.');
    } catch (err) {
      announceError(err instanceof Error ? err.message : 'Failed to remove track.');
    }
  };

  const handleSwapTrack = async (trackId: number) => {
    if (!activePlaylist) return;
    try {
      const result = await swapPlaylistTrackApi(activePlaylist.id, trackId);
      await refreshSidebarLists(result.playlist);
      announceSuccess(
        `Swapped "${result.previousTrack.title}" for "${result.swappedTrack.title}" by ${result.swappedTrack.artist}.`,
      );
    } catch (err) {
      announceError(err instanceof Error ? err.message : 'Failed to swap track.');
    }
  };

  const handleAddTrack = async (ratingKey: string) => {
    if (!activePlaylist) return;
    try {
      const updated = await addTrackToPlaylistApi(activePlaylist.id, ratingKey);
      await refreshSidebarLists(updated);
      announcePolite('Added track to playlist.');
    } catch (err) {
      announceError(err instanceof Error ? err.message : 'Failed to add track.');
    }
  };

  const handleSyncPlaylistToPlex = async () => {
    if (!activePlaylist) return;
    setSyncingPlaylist(true);
    setBanner(null);
    try {
      const result = await syncPlaylistToPlexApi(activePlaylist.id);
      await refreshSidebarLists(result.playlist);
      announceSuccess(
        `${result.createdNew ? 'Created' : 'Updated'} "${result.playlist.name}" in Plex with ${result.tracksSynced} tracks` +
          (result.chunksSent > 1 ? ` (${result.chunksSent} batches).` : '.'),
      );
    } catch (err) {
      announceError(err instanceof Error ? err.message : 'Failed to sync playlist to Plex.');
    } finally {
      setSyncingPlaylist(false);
    }
  };

  const handleImportPlexPlaylist = async (plexPlaylistId: string) => {
    setBanner(null);
    const result = await importPlexPlaylistApi(plexPlaylistId);
    await refreshSidebarLists(result.playlist);
    const note =
      result.unmatchedCount > 0
        ? ` (${result.matchedInCache} matched in local cache, ${result.unmatchedCount} imported from Plex metadata).`
        : '.';
    announceSuccess(
      `Imported "${result.playlist.name}" (${result.totalTracks} tracks)${note}`,
    );
  };

  const handleImportPlexPlaylistsBatch = async (plexPlaylistIds: string[]) => {
    setBanner(null);
    const result = await importPlexPlaylistsBatchApi(plexPlaylistIds);
    const updatedList = await fetchPlaylists();
    setPlaylists(updatedList);
    const firstImported = result.imported[0]?.playlist;
    if (firstImported) {
      setActivePlaylist(firstImported);
    }
    if (result.imported.length > 0) {
      const totalTracks = result.imported.reduce((sum, item) => sum + item.totalTracks, 0);
      const suffix =
        result.failed.length > 0 ? ` (${result.failed.length} failed).` : '.';
      announceSuccess(
        `Imported ${result.imported.length} ${result.imported.length === 1 ? 'playlist' : 'playlists'} from Plex (${totalTracks} total tracks)${suffix}`,
      );
    }
    return result;
  };

  const handlePullPlexPlaylist = async () => {
    if (!activePlaylist) return;
    setPullingPlaylist(true);
    setBanner(null);
    try {
      let result;
      try {
        result = await pullPlexPlaylistApi(activePlaylist.id, false);
      } catch (err) {
        if (err instanceof ApiError && err.code === 'LOCAL_CHANGES_CONFLICT') {
          const confirmed = window.confirm(
            `"${activePlaylist.name}" has unsynced local changes. Refreshing from Plex will overwrite your local edits. Continue?`,
          );
          if (!confirmed) {
            return;
          }
          result = await pullPlexPlaylistApi(activePlaylist.id, true);
        } else {
          throw err;
        }
      }
      await refreshSidebarLists(result.playlist);
      announceSuccess(
        `Refreshed "${result.playlist.name}" from Plex (${result.totalTracks} tracks).`,
      );
    } catch (err) {
      announceError(err instanceof Error ? err.message : 'Failed to refresh playlist from Plex.');
    } finally {
      setPullingPlaylist(false);
    }
  };

  return (
    <div className="app-shell">
      <a href="#main-content" className="skip-link visually-hidden">
        Skip to main content
      </a>

      <Header
        libraryStatus={libraryStatus}
        syncing={syncingLibrary}
        onSyncNow={() => void handleSyncLibrary()}
        onOpenLogs={() => setLogsOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        onGoHome={() => setActivePlaylist(null)}
      />

      <div className="app-body">
        <PlaylistSidebar
          playlists={playlists}
          activePlaylistId={activePlaylist?.id ?? null}
          onSelectPlaylist={(id) => void handleSelectPlaylist(id)}
          onNewPlaylist={() => {
            setActivePlaylist(null);
            setBanner(null);
          }}
          onImportFromPlex={() => setImportOpen(true)}
          onDeletePlaylist={(pl) => setPlaylistToDelete(pl)}
        />

        <main className="main-content">
          <div className="page-title-row">
            <div>
              <h1 id="main-content" className="page-heading" tabIndex={-1}>
                {activePlaylist ? activePlaylist.name : 'Sequential Playlist Builder'}
              </h1>
              <p className="page-subtitle">
                {activePlaylist
                  ? 'Review, edit, and reorder your local SQLite draft, then sync it directly to Plex.'
                  : 'Pick a seed track from your cached Plex library and chain similar songs sequentially via ListenBrainz.'}
              </p>
            </div>
          </div>

          {banner && (
            <div
              className={`banner ${banner.kind === 'error' ? 'banner-error' : 'banner-success'}`}
              role={banner.kind === 'error' ? 'alert' : 'status'}
            >
              <div className="banner-body">
                {banner.kind === 'error' ? (
                  <AlertIcon size={18} />
                ) : (
                  <CheckCircleIcon size={18} />
                )}
                <span>{banner.message}</span>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setBanner(null)}
              >
                Dismiss
              </button>
            </div>
          )}

          {building && (
            <ChainProgress
              currentCount={buildCurrent}
              targetLimit={buildTarget}
              events={buildEvents}
              onCancel={handleCancelBuild}
            />
          )}

          {activePlaylist ? (
            <PlaylistEditor
              playlist={activePlaylist}
              building={building}
              syncingToPlex={syncingPlaylist}
              pullingFromPlex={pullingPlaylist}
              filterOptions={filterOptions}
              defaultControls={settings}
              onRename={handleRenamePlaylist}
              onMoveTrack={handleMoveTrack}
              onSwapTrack={handleSwapTrack}
              onRemoveTrack={handleRemoveTrack}
              onAddTrack={handleAddTrack}
              onContinueChain={(params) => void handleContinueChain(params)}
              onSyncToPlex={handleSyncPlaylistToPlex}
              onPullFromPlex={handlePullPlexPlaylist}
              onUpdateSchedule={async (payload: UpdatePlaylistScheduleRequest) => {
                const updated = await updatePlaylistSchedule(activePlaylist.id, payload);
                setActivePlaylist(updated);
                setPlaylists(await fetchPlaylists());
                announcePolite(
                  updated.scheduleIntervalMinutes > 0
                    ? `Schedule saved for ${updated.name}.`
                    : `Schedule disabled for ${updated.name}.`,
                );
              }}
              onRunScheduleNow={async () => {
                const updated = await runPlaylistScheduleNow(activePlaylist.id);
                setActivePlaylist(updated);
                setPlaylists(await fetchPlaylists());
                announcePolite(`Scheduled refresh completed for ${updated.name}.`);
              }}
              onNewChain={() => {
                setActivePlaylist(null);
                setBanner(null);
              }}
            />
          ) : (
            <SeedSearch
              libraryTrackCount={libraryStatus?.totalTracks ?? 0}
              building={building}
              filterOptions={filterOptions}
              defaultControls={settings}
              onGenerate={(params) => void handleGeneratePlaylist(params)}
              onOpenSettings={() => setSettingsOpen(true)}
              onSyncNow={() => void handleSyncLibrary()}
              syncing={syncingLibrary}
            />
          )}
        </main>
      </div>

      <footer className="app-footer">
        <span className="footer-version">
          {versionInfo ? (
            <>
              <span>v{versionInfo.currentVersion}</span>
              <span
                className={`footer-branch ${
                  versionInfo.branch === 'develop' ? 'footer-branch-develop' : 'footer-branch-main'
                }`}
              >
                {versionInfo.branch}
              </span>
              <span aria-hidden="true">·</span>
              {versionInfo.updateAvailable && versionInfo.latestVersion ? (
                versionInfo.releaseUrl ? (
                  <a
                    className="footer-update-link"
                    href={versionInfo.releaseUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Update available (v{versionInfo.latestVersion})
                  </a>
                ) : (
                  <span className="footer-update-link">
                    Update available (v{versionInfo.latestVersion})
                  </span>
                )
              ) : versionInfo.latestVersion ? (
                <span className="footer-up-to-date">Up to date</span>
              ) : (
                <span>Update check unavailable</span>
              )}
            </>
          ) : (
            <span>Checking version…</span>
          )}
        </span>
        <span>
          {libraryStatus?.syncIntervalMinutes
            ? `Auto-sync every ${libraryStatus.syncIntervalMinutes} min`
            : 'Auto-sync disabled (manual sync)'}
        </span>
      </footer>

      <SettingsDialog
        open={settingsOpen}
        settings={settings}
        onClose={() => setSettingsOpen(false)}
        onSave={handleSaveSettings}
      />

      <LogsDialog open={logsOpen} onClose={() => setLogsOpen(false)} />

      <ImportPlexPlaylistDialog
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onImport={handleImportPlexPlaylist}
        onImportBatch={handleImportPlexPlaylistsBatch}
        onOpenExisting={(localId) => void handleSelectPlaylist(localId)}
      />

      <DeletePlaylistDialog
        playlist={playlistToDelete}
        onClose={() => setPlaylistToDelete(null)}
        onConfirm={handleConfirmDeletePlaylist}
      />

      <LiveAnnouncer
        politeMessage={politeAnnouncement}
        assertiveMessage={assertiveAnnouncement}
      />
    </div>
  );
}
