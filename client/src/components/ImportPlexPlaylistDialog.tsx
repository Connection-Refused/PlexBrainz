import { useCallback, useEffect, useRef, useState } from 'react';
import type { PlexAudioPlaylistSummary } from '../../../shared/types';
import { fetchPlexPlaylists, formatDuration } from '../api';
import { AlertIcon, CheckCircleIcon, CloseIcon, DownloadCloudIcon, SyncIcon } from './Icons';

interface ImportPlexPlaylistDialogProps {
  open: boolean;
  onClose: () => void;
  onImport: (plexPlaylistId: string) => Promise<void>;
  onOpenExisting: (localPlaylistId: number) => void;
}

export function ImportPlexPlaylistDialog({
  open,
  onClose,
  onImport,
  onOpenExisting,
}: ImportPlexPlaylistDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [playlists, setPlaylists] = useState<PlexAudioPlaylistSummary[]>([]);
  const [filter, setFilter] = useState('');
  const [loading, setLoading] = useState(false);
  const [importingId, setImportingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadPlaylists = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await fetchPlexPlaylists();
      setPlaylists(list);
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
      void loadPlaylists();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, loadPlaylists]);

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

  const needle = filter.trim().toLowerCase();
  const visible = needle
    ? playlists.filter((pl) => pl.title.toLowerCase().includes(needle))
    : playlists;

  return (
    <dialog
      ref={dialogRef}
      className="plex-dialog"
      aria-labelledby="import-plex-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="dialog-inner">
        <div className="dialog-header">
          <h2 id="import-plex-dialog-title">Import Plex Playlists</h2>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            aria-label="Close import dialog"
            onClick={onClose}
          >
            <CloseIcon size={18} />
          </button>
        </div>

        <div className="dialog-body">
          <p className="field-hint" style={{ marginTop: 0 }}>
            Browse audio playlists on your Plex Media Server and import them into PlexBrainz for
            editing and in-place syncing.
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
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void loadPlaylists()}
              disabled={loading || importingId !== null}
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
                return (
                  <li key={pl.plexPlaylistId} className="import-playlist-item">
                    <div className="import-playlist-info">
                      <div className="import-playlist-title">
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
                      </div>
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
                          className="btn btn-primary btn-sm"
                          disabled={pl.smart || importingId !== null}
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
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </dialog>
  );
}
