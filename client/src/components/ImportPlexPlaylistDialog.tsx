import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BulkImportPlexPlaylistsResult,
  PlexAudioPlaylistSummary,
} from '../../../shared/types';
import { fetchPlexPlaylists, formatDuration } from '../api';
import { AlertIcon, CheckCircleIcon, CloseIcon, DownloadCloudIcon, SyncIcon } from './Icons';

interface ImportPlexPlaylistDialogProps {
  open: boolean;
  onClose: () => void;
  onImport: (plexPlaylistId: string) => Promise<void>;
  onImportBatch: (plexPlaylistIds: string[]) => Promise<BulkImportPlexPlaylistsResult>;
  onOpenExisting: (localPlaylistId: number) => void;
}

export function ImportPlexPlaylistDialog({
  open,
  onClose,
  onImport,
  onImportBatch,
  onOpenExisting,
}: ImportPlexPlaylistDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [playlists, setPlaylists] = useState<PlexAudioPlaylistSummary[]>([]);
  const [filter, setFilter] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [importingId, setImportingId] = useState<string | null>(null);
  const [bulkImporting, setBulkImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadPlaylists = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await fetchPlexPlaylists();
      setPlaylists(list);
      // Prune selections that are no longer importable
      const importableIds = new Set(
        list.filter((p) => !p.smart && p.localPlaylistId === null).map((p) => p.plexPlaylistId),
      );
      setSelectedIds((prev) => new Set(Array.from(prev).filter((id) => importableIds.has(id))));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch Plex playlists.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) {
        dialog.showModal();
      }
      setFilter('');
      setSelectedIds(new Set());
      void loadPlaylists();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, loadPlaylists]);

  const busy = importingId !== null || bulkImporting;

  const handleImportClick = async (plexPlaylistId: string) => {
    setImportingId(plexPlaylistId);
    setError(null);
    try {
      await onImport(plexPlaylistId);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to import playlist from Plex.');
    } finally {
      setImportingId(null);
    }
  };

  const handleBulkImportClick = async () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    setBulkImporting(true);
    setError(null);
    try {
      const result = await onImportBatch(ids);
      if (result.failed.length === 0) {
        onClose();
        return;
      }
      setError(
        `Imported ${result.imported.length} playlist(s), ${result.failed.length} failed: ${result.failed[0]?.error ?? ''}`,
      );
      await loadPlaylists();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Bulk import failed.');
    } finally {
      setBulkImporting(false);
    }
  };

  const needle = filter.trim().toLowerCase();
  const visible = needle
    ? playlists.filter((pl) => pl.title.toLowerCase().includes(needle))
    : playlists;

  const visibleImportable = visible.filter((pl) => !pl.smart && pl.localPlaylistId === null);
  const allVisibleSelected =
    visibleImportable.length > 0 &&
    visibleImportable.every((pl) => selectedIds.has(pl.plexPlaylistId));

  const toggleSelect = (plexPlaylistId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(plexPlaylistId)) {
        next.delete(plexPlaylistId);
      } else {
        next.add(plexPlaylistId);
      }
      return next;
    });
  };

  const toggleSelectAllVisible = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const pl of visibleImportable) {
          next.delete(pl.plexPlaylistId);
        }
      } else {
        for (const pl of visibleImportable) {
          next.add(pl.plexPlaylistId);
        }
      }
      return next;
    });
  };

  return (
    <dialog
      ref={dialogRef}
      className="plex-dialog"
      aria-labelledby="import-plex-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className="dialog-inner">
        <div className="dialog-header">
          <h2 id="import-plex-dialog-title">Import Plex Playlists</h2>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            aria-label="Close import dialog"
            disabled={busy}
            onClick={onClose}
          >
            <CloseIcon size={18} />
          </button>
        </div>

        <div className="dialog-body">
          <p className="field-hint" style={{ marginTop: 0 }}>
            Select one or more audio playlists on your Plex Media Server to import into PlexBrainz
            for editing and in-place syncing.
          </p>

          <div className="import-toolbar">
            <label htmlFor="import-plex-filter" className="visually-hidden">
              Filter Plex playlists
            </label>
            <input
              id="import-plex-filter"
              type="search"
              placeholder="Filter Plex playlists…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            {visibleImportable.length > 0 && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={toggleSelectAllVisible}
                disabled={busy}
              >
                {allVisibleSelected ? 'Clear' : `Select All (${visibleImportable.length})`}
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void loadPlaylists()}
              disabled={loading || busy}
            >
              <SyncIcon className={loading ? 'spin' : undefined} size={14} />
              <span>Refresh</span>
            </button>
          </div>

          {error && (
            <div className="banner banner-error" role="alert" style={{ marginTop: '0.75rem' }}>
              <div className="banner-body">
                <AlertIcon size={16} />
                <span>{error}</span>
              </div>
            </div>
          )}

          {loading && playlists.length === 0 ? (
            <p className="field-hint" style={{ marginTop: '1rem' }}>
              Loading audio playlists from Plex…
            </p>
          ) : visible.length === 0 ? (
            <p className="field-hint" style={{ marginTop: '1rem' }}>
              {playlists.length === 0
                ? 'No audio playlists found on your Plex Media Server.'
                : 'No Plex playlists match your filter.'}
            </p>
          ) : (
            <ul className="import-playlist-list" role="list">
              {visible.map((pl) => {
                const isImporting = importingId === pl.plexPlaylistId;
                const isLinked = pl.localPlaylistId !== null;
                const importable = !pl.smart && !isLinked;
                const isSelected = selectedIds.has(pl.plexPlaylistId);
                const checkboxId = `import-select-${pl.plexPlaylistId}`;
                return (
                  <li
                    key={pl.plexPlaylistId}
                    className={`import-playlist-item${isSelected ? ' is-selected' : ''}`}
                  >
                    <div className="import-playlist-select">
                      <input
                        id={checkboxId}
                        type="checkbox"
                        checked={isSelected}
                        disabled={!importable || busy}
                        aria-label={`Select ${pl.title}`}
                        onChange={() => toggleSelect(pl.plexPlaylistId)}
                      />
                    </div>

                    <div className="import-playlist-info">
                      <label htmlFor={importable ? checkboxId : undefined} className="import-playlist-title">
                        <strong>{pl.title}</strong>
                        {pl.smart && <span className="badge">Smart</span>}
                        {isLinked && (
                          <span className="badge badge-synced">
                            <CheckCircleIcon size={12} />
                            <span>
                              {pl.localStatus === 'modified' ? 'Imported (Modified)' : 'Imported'}
                            </span>
                          </span>
                        )}
                      </label>
                      <div className="import-playlist-meta">
                        <span>
                          {pl.trackCount} {pl.trackCount === 1 ? 'track' : 'tracks'}
                        </span>
                        {pl.durationMs > 0 && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{formatDuration(pl.durationMs)}</span>
                          </>
                        )}
                        {pl.updatedAt && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>Updated {new Date(pl.updatedAt).toLocaleDateString()}</span>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="import-playlist-actions">
                      {isLinked && pl.localPlaylistId !== null ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={() => {
                            onOpenExisting(pl.localPlaylistId!);
                            onClose();
                          }}
                        >
                          Open
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={pl.smart || busy}
                          title={
                            pl.smart
                              ? 'Smart playlists cannot be manually edited or synced'
                              : undefined
                          }
                          onClick={() => void handleImportClick(pl.plexPlaylistId)}
                        >
                          <DownloadCloudIcon size={14} />
                          <span>{isImporting ? 'Importing…' : 'Import'}</span>
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="dialog-footer">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            Close
          </button>
          {selectedIds.size > 0 && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void handleBulkImportClick()}
            >
              <DownloadCloudIcon size={15} />
              <span>
                {bulkImporting
                  ? `Importing ${selectedIds.size}…`
                  : `Import Selected (${selectedIds.size})`}
              </span>
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}
