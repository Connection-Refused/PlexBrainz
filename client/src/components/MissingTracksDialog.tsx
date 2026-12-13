import { useEffect, useRef, useState } from 'react';
import type { MissingTrackRecord } from '../../../shared/types';
import { addMissingTrackToLidarr, fetchMissingTracks } from '../api';
import { AlertIcon, CheckCircleIcon, CloseIcon } from './Icons';

interface MissingTracksDialogProps {
  open: boolean;
  playlistId: number;
  playlistName: string;
  hasLidarrConfigured: boolean;
  onClose: () => void;
}

function escapeCsvCell(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function triggerDownload(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function MissingTracksDialog({
  open,
  playlistId,
  playlistName,
  hasLidarrConfigured,
  onClose,
}: MissingTracksDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [tracks, setTracks] = useState<MissingTrackRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lidarrStatus, setLidarrStatus] = useState<
    Record<number, { state: 'adding' | 'added' | 'exists' | 'error'; message?: string }>
  >({});

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      if (!dialog.open) {
        dialog.showModal();
      }
      setLoading(true);
      setError(null);
      setLidarrStatus({});
      void fetchMissingTracks(playlistId)
        .then((items) => setTracks(items))
        .catch((err) =>
          setError(err instanceof Error ? err.message : 'Failed to load missing tracks.'),
        )
        .finally(() => setLoading(false));
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, playlistId]);

  const safeFileSlug =
    playlistName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || `playlist-${playlistId}`;

  const handleExportCsv = () => {
    const header = ['Artist', 'Title', 'Recording MBID', 'Hit Count', 'Best Score', 'ListenBrainz URL'];
    const rows = tracks.map((t) => [
      escapeCsvCell(t.artist),
      escapeCsvCell(t.title),
      escapeCsvCell(t.recordingMbid ?? ''),
      String(t.hitCount),
      t.bestScore !== null ? t.bestScore.toFixed(3) : '',
      t.recordingMbid ? `https://listenbrainz.org/track/${t.recordingMbid}` : '',
    ]);
    const csv = [header.join(','), ...rows.map((r) => r.join(','))].join('\r\n');
    triggerDownload(`${safeFileSlug}-missing-matches.csv`, csv, 'text/csv;charset=utf-8');
  };

  const handleExportJson = () => {
    const json = JSON.stringify(
      {
        playlistId,
        playlistName,
        exportedAt: new Date().toISOString(),
        missingTracks: tracks,
      },
      null,
      2,
    );
    triggerDownload(`${safeFileSlug}-missing-matches.json`, json, 'application/json;charset=utf-8');
  };

  const handleExportMarkdown = () => {
    const lines = [
      `# Missing Matches: ${playlistName}`,
      '',
      `Exported ${new Date().toLocaleString()} (${tracks.length} tracks)`,
      '',
      '| Artist | Title | Hits | Score | Links |',
      '| --- | --- | ---: | ---: | --- |',
      ...tracks.map((t) => {
        const links = t.recordingMbid
          ? `[ListenBrainz](https://listenbrainz.org/track/${t.recordingMbid}) · [MusicBrainz](https://musicbrainz.org/recording/${t.recordingMbid})`
          : '—';
        const score = t.bestScore !== null ? `${Math.round(t.bestScore * 100)}%` : '—';
        return `| ${t.artist.replace(/\|/g, '\\|')} | ${t.title.replace(/\|/g, '\\|')} | ${t.hitCount} | ${score} | ${links} |`;
      }),
    ];
    triggerDownload(`${safeFileSlug}-missing-matches.md`, lines.join('\n'), 'text/markdown;charset=utf-8');
  };

  const handleAddToLidarr = async (track: MissingTrackRecord) => {
    setLidarrStatus((prev) => ({ ...prev, [track.id]: { state: 'adding' } }));
    try {
      const result = await addMissingTrackToLidarr(playlistId, {
        artist: track.artist,
        title: track.title,
        recordingMbid: track.recordingMbid,
      });
      if (!result.ok) {
        setLidarrStatus((prev) => ({
          ...prev,
          [track.id]: { state: 'error', message: result.error ?? 'Failed to add album to Lidarr.' },
        }));
        return;
      }
      setLidarrStatus((prev) => ({
        ...prev,
        [track.id]: {
          state: result.alreadyExists ? 'exists' : 'added',
          message: result.albumTitle
            ? `${result.alreadyExists ? 'Already in Lidarr' : 'Added'}: ${result.albumTitle}`
            : undefined,
        },
      }));
    } catch (err) {
      setLidarrStatus((prev) => ({
        ...prev,
        [track.id]: {
          state: 'error',
          message: err instanceof Error ? err.message : 'Lidarr request failed.',
        },
      }));
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="plex-dialog"
      style={{ maxWidth: '860px', width: '92vw' }}
      aria-labelledby="missing-tracks-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="dialog-inner">
        <div className="dialog-header">
          <div>
            <h2 id="missing-tracks-dialog-title">Missing Matches</h2>
            <p className="field-hint">
              ListenBrainz recommendations skipped during chaining because they are not in your local
              Plex library.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            aria-label="Close missing matches dialog"
            onClick={onClose}
          >
            <CloseIcon size={18} />
          </button>
        </div>

        <div className="dialog-body form-stack">
          {error && (
            <div className="banner banner-error" role="alert">
              <div className="banner-body">
                <AlertIcon size={18} />
                <span>{error}</span>
              </div>
            </div>
          )}

          {!hasLidarrConfigured && (
            <div className="banner" role="note">
              <div className="banner-body">
                <span>
                  Tip: Configure your Lidarr URL and API key in Settings to add missing albums
                  directly from this list.
                </span>
              </div>
            </div>
          )}

          {tracks.length > 0 && (
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
              <span className="field-hint" style={{ marginRight: 'auto' }}>
                Showing {tracks.length} skipped {tracks.length === 1 ? 'track' : 'tracks'} sorted by
                recommendation frequency.
              </span>
              <button type="button" className="btn btn-sm" onClick={handleExportCsv}>
                Export CSV
              </button>
              <button type="button" className="btn btn-sm" onClick={handleExportJson}>
                Export JSON
              </button>
              <button type="button" className="btn btn-sm" onClick={handleExportMarkdown}>
                Export Markdown
              </button>
            </div>
          )}

          {loading ? (
            <p className="field-hint">Loading missing matches…</p>
          ) : tracks.length === 0 ? (
            <p className="field-hint">
              No missing tracks were recorded for this playlist yet. Build or continue a chain to
              collect skipped ListenBrainz recommendations.
            </p>
          ) : (
            <div style={{ overflowX: 'auto', maxHeight: '55vh' }}>
              <table className="missing-tracks-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.9rem' }}>
                <thead>
                  <tr style={{ textAlign: 'left', borderBottom: '1px solid var(--border-subtle, #333)' }}>
                    <th style={{ padding: '0.5rem 0.4rem' }}>Artist</th>
                    <th style={{ padding: '0.5rem 0.4rem' }}>Track</th>
                    <th style={{ padding: '0.5rem 0.4rem', textAlign: 'right' }}>Hits</th>
                    <th style={{ padding: '0.5rem 0.4rem' }}>Links</th>
                    <th style={{ padding: '0.5rem 0.4rem', textAlign: 'right' }}>Lidarr</th>
                  </tr>
                </thead>
                <tbody>
                  {tracks.map((track) => {
                    const status = lidarrStatus[track.id];
                    return (
                      <tr
                        key={track.id}
                        style={{ borderBottom: '1px solid var(--border-subtle, #262626)' }}
                      >
                        <td style={{ padding: '0.5rem 0.4rem', fontWeight: 500 }}>{track.artist}</td>
                        <td style={{ padding: '0.5rem 0.4rem' }}>{track.title}</td>
                        <td style={{ padding: '0.5rem 0.4rem', textAlign: 'right' }}>
                          {track.hitCount}×
                        </td>
                        <td style={{ padding: '0.5rem 0.4rem', whiteSpace: 'nowrap' }}>
                          {track.recordingMbid ? (
                            <span style={{ display: 'inline-flex', gap: '0.4rem' }}>
                              <a
                                href={`https://listenbrainz.org/track/${track.recordingMbid}`}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                LB
                              </a>
                              <a
                                href={`https://musicbrainz.org/recording/${track.recordingMbid}`}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                MB
                              </a>
                            </span>
                          ) : (
                            <span className="field-hint">—</span>
                          )}
                        </td>
                        <td style={{ padding: '0.5rem 0.4rem', textAlign: 'right' }}>
                          {status?.state === 'added' || status?.state === 'exists' ? (
                            <span
                              className="badge badge-synced"
                              title={status.message}
                              style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}
                            >
                              <CheckCircleIcon size={12} />
                              <span>{status.state === 'exists' ? 'In Lidarr' : 'Added'}</span>
                            </span>
                          ) : (
                            <div style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', gap: '0.2rem' }}>
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={!hasLidarrConfigured || status?.state === 'adding'}
                                title={
                                  hasLidarrConfigured
                                    ? 'Resolve album via MusicBrainz and add to Lidarr'
                                    : 'Configure Lidarr in Settings first'
                                }
                                onClick={() => void handleAddToLidarr(track)}
                              >
                                {status?.state === 'adding' ? 'Adding…' : 'Add Album'}
                              </button>
                              {status?.state === 'error' && (
                                <span className="field-error" style={{ fontSize: '0.75rem' }}>
                                  {status.message}
                                </span>
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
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
