import type { LibraryStatus } from '../../../shared/types';
import { PlexLogoIcon, SettingsIcon, SyncIcon, TerminalIcon } from './Icons';

interface HeaderProps {
  libraryStatus: LibraryStatus | null;
  syncing: boolean;
  onSyncNow: () => void;
  onOpenLogs: () => void;
  onOpenSettings: () => void;
  onGoHome: () => void;
}

function formatRelativeSync(iso: string | null | undefined): string {
  if (!iso) return 'Not synced yet';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Not synced yet';
  const diffMin = Math.round((Date.now() - date.getTime()) / 60_000);
  if (diffMin < 1) return 'Synced just now';
  if (diffMin < 60) return `Synced ${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `Synced ${diffHr}h ago`;
  return `Synced ${date.toLocaleDateString()}`;
}

export function Header({
  libraryStatus,
  syncing,
  onSyncNow,
  onOpenLogs,
  onOpenSettings,
  onGoHome,
}: HeaderProps) {
  const trackCount = libraryStatus?.totalTracks ?? 0;
  const lastSuccessIso =
    libraryStatus?.lastRun?.status === 'success' ? libraryStatus.lastRun.finishedAt : null;

  return (
    <header className="app-header">
      <a
        href="#main-content"
        className="brand"
        onClick={(e) => {
          e.preventDefault();
          onGoHome();
        }}
      >
        <PlexLogoIcon size={30} />
        <span className="brand-wordmark">
          plex<span className="brand-fm">Brainz</span>
        </span>
      </a>

      <div className="header-controls">
        <div className="library-pill">
          <strong>{trackCount.toLocaleString()}</strong>
          <span>tracks cached</span>
          <span aria-hidden="true">·</span>
          <span>{formatRelativeSync(lastSuccessIso)}</span>
        </div>

        <button
          type="button"
          className="btn"
          onClick={onSyncNow}
          disabled={syncing}
        >
          <SyncIcon className={syncing ? 'spin' : undefined} size={16} />
          <span>{syncing ? 'Syncing Library…' : 'Sync Now'}</span>
        </button>

        <button type="button" className="btn" onClick={onOpenLogs}>
          <TerminalIcon size={16} />
          <span>Logs</span>
        </button>

        <button type="button" className="btn" onClick={onOpenSettings}>
          <SettingsIcon size={16} />
          <span>Settings</span>
        </button>
      </div>
    </header>
  );
}
