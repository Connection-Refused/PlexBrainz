import type { PlaylistSummary } from '../../../shared/types';
import { CheckCircleIcon, DownloadCloudIcon, PlusIcon, SparkChainIcon, TrashIcon } from './Icons';

interface PlaylistSidebarProps {
  playlists: PlaylistSummary[];
  activePlaylistId: number | null;
  onSelectPlaylist: (id: number) => void;
  onNewPlaylist: () => void;
  onImportFromPlex: () => void;
  onDeletePlaylist: (playlist: PlaylistSummary) => void;
}

function renderStatusBadge(status: PlaylistSummary['status']) {
  if (status === 'synced') {
    return (
      <span className="badge badge-synced">
        <CheckCircleIcon size={12} />
        <span>Synced</span>
      </span>
    );
  }
  if (status === 'modified') {
    return (
      <span className="badge badge-modified">
        <SparkChainIcon size={12} />
        <span>Modified</span>
      </span>
    );
  }
  if (status === 'building') {
    return (
      <span className="badge badge-building">
        <SparkChainIcon size={12} />
        <span>Building</span>
      </span>
    );
  }
  return <span className="badge">Draft</span>;
}

export function PlaylistSidebar({
  playlists,
  activePlaylistId,
  onSelectPlaylist,
  onNewPlaylist,
  onImportFromPlex,
  onDeletePlaylist,
}: PlaylistSidebarProps) {
  return (
    <aside className="sidebar" aria-label="Saved playlists">
      <div className="sidebar-header">
        <h2 className="sidebar-title">Local Playlists</h2>
        <div className="sidebar-actions">
          <button
            type="button"
            className="btn btn-sm"
            onClick={onImportFromPlex}
            title="Import existing audio playlists from Plex"
          >
            <DownloadCloudIcon size={14} />
            <span>Import</span>
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={onNewPlaylist}>
            <PlusIcon size={15} />
            <span>New</span>
          </button>
        </div>
      </div>

      {playlists.length === 0 ? (
        <p className="field-hint">
          No playlists yet. Select a seed track and build your first sequential ListenBrainz chain.
        </p>
      ) : (
        <ul className="playlist-nav-list" role="list">
          {playlists.map((pl) => {
            const isActive = activePlaylistId === pl.id;
            return (
              <li
                key={pl.id}
                className={`playlist-nav-item${isActive ? ' is-active' : ''}`}
              >
                <button
                  type="button"
                  className="playlist-nav-select"
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => onSelectPlaylist(pl.id)}
                >
                  <span className="playlist-nav-name">{pl.name}</span>
                  <span className="playlist-nav-meta">
                    <span>
                      {pl.trackCount} {pl.trackCount === 1 ? 'track' : 'tracks'}
                    </span>
                    {pl.scheduleIntervalMinutes > 0 && (
                      <span
                        className="badge"
                        title={`Auto-refresh every ${pl.scheduleIntervalMinutes >= 1440 ? `${Math.round(pl.scheduleIntervalMinutes / 1440)}d` : `${Math.round(pl.scheduleIntervalMinutes / 60)}h`} (${pl.scheduleMode})`}
                      >
                        Auto
                      </span>
                    )}
                    {renderStatusBadge(pl.status)}
                  </span>
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-icon"
                  aria-label={`Delete playlist ${pl.name}`}
                  onClick={() => onDeletePlaylist(pl)}
                >
                  <TrashIcon size={15} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}
