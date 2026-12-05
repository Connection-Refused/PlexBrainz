import { useEffect, useRef, useState } from 'react';
import type { PlaylistSummary } from '../../../shared/types';
import { AlertIcon, CloseIcon, TrashIcon } from './Icons';

interface DeletePlaylistDialogProps {
  playlist: PlaylistSummary | null;
  onClose: () => void;
  onConfirm: (playlist: PlaylistSummary, deleteFromPlex: boolean) => Promise<void>;
}

export function DeletePlaylistDialog({
  playlist,
  onClose,
  onConfirm,
}: DeletePlaylistDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [deleteFromPlex, setDeleteFromPlex] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (playlist) {
      setDeleteFromPlex(false);
      setError(null);
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [playlist]);

  const handleConfirm = async () => {
    if (!playlist) return;
    setDeleting(true);
    setError(null);
    try {
      await onConfirm(playlist, deleteFromPlex);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete playlist.');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="plex-dialog"
      aria-labelledby="delete-playlist-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!deleting) onClose();
      }}
    >
      <div className="dialog-inner">
        <div className="dialog-header">
          <h2 id="delete-playlist-dialog-title">Delete Playlist</h2>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            aria-label="Close delete dialog"
            disabled={deleting}
            onClick={onClose}
          >
            <CloseIcon size={18} />
          </button>
        </div>

        <div className="dialog-body">
          {playlist && (
            <>
              <p style={{ marginTop: 0 }}>
                Are you sure you want to delete <strong>{playlist.name}</strong> from PlexBrainz?
              </p>

              {playlist.plexPlaylistId ? (
                <div className="checkbox-group" style={{ marginTop: '0.85rem' }}>
                  <div className="checkbox-row">
                    <input
                      id="delete-from-plex-checkbox"
                      type="checkbox"
                      checked={deleteFromPlex}
                      disabled={deleting}
                      onChange={(e) => setDeleteFromPlex(e.target.checked)}
                    />
                    <label htmlFor="delete-from-plex-checkbox">
                      Also delete this playlist from Plex Media Server
                    </label>
                  </div>
                  <p className="field-hint" style={{ margin: '0.35rem 0 0' }}>
                    {deleteFromPlex
                      ? 'This will permanently remove the playlist from both PlexBrainz and your Plex server.'
                      : 'Leave unchecked to remove only the local PlexBrainz copy and keep the playlist on Plex.'}
                  </p>
                </div>
              ) : (
                <p className="field-hint" style={{ marginBottom: 0 }}>
                  This is a local draft and has not been synced to Plex.
                </p>
              )}

              {error && (
                <div className="banner banner-error" role="alert" style={{ marginTop: '0.85rem' }}>
                  <div className="banner-body">
                    <AlertIcon size={16} />
                    <span>{error}</span>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        <div className="dialog-footer">
          <button type="button" className="btn" disabled={deleting} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={deleting}
            onClick={() => void handleConfirm()}
          >
            <TrashIcon size={15} />
            <span>{deleting ? 'Deleting…' : 'Delete Playlist'}</span>
          </button>
        </div>
      </div>
    </dialog>
  );
}
