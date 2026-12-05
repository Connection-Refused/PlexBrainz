import { useCallback, useEffect, useRef, useState } from 'react';
import type { LogEntry, LogLevel } from '../../../shared/types';
import { clearLogs, fetchLogs } from '../api';
import { CloseIcon, SyncIcon } from './Icons';

interface LogsDialogProps {
  open: boolean;
  onClose: () => void;
}

function formatLogTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function LogsDialog({ open, onClose }: LogsDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [filter, setFilter] = useState<'all' | LogLevel>('all');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadLogs = useCallback(async () => {
    setLoading(true);
    try {
      const entries = await fetchLogs(300);
      setLogs(entries);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load logs.');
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
      void loadLogs();
      const timer = setInterval(() => {
        void loadLogs();
      }, 2000);
      return () => clearInterval(timer);
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, loadLogs]);

  const handleClear = async () => {
    try {
      await clearLogs();
      setLogs([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to clear logs.');
    }
  };

  const filtered = filter === 'all' ? logs : logs.filter((entry) => entry.level === filter);
  const displayLogs = [...filtered].reverse();

  return (
    <dialog
      ref={dialogRef}
      className="plex-dialog logs-dialog"
      aria-labelledby="logs-dialog-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="dialog-inner">
        <div className="dialog-header">
          <h2 id="logs-dialog-title">Application Logs</h2>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            aria-label="Close logs dialog"
            onClick={onClose}
          >
            <CloseIcon size={18} />
          </button>
        </div>

        <div className="dialog-body logs-body">
          <div className="logs-toolbar">
            <div className="logs-filters" role="group" aria-label="Filter log level">
              {(['all', 'info', 'warn', 'error'] as const).map((lvl) => (
                <button
                  key={lvl}
                  type="button"
                  className={`btn btn-sm${filter === lvl ? ' btn-primary' : ''}`}
                  onClick={() => setFilter(lvl)}
                >
                  {lvl === 'all' ? 'All' : lvl.toUpperCase()}
                </button>
              ))}
            </div>

            <div className="logs-actions">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void loadLogs()}
                disabled={loading}
              >
                <SyncIcon className={loading ? 'spin' : undefined} size={14} />
                <span>Refresh</span>
              </button>
              <button type="button" className="btn btn-sm" onClick={() => void handleClear()}>
                Clear
              </button>
            </div>
          </div>

          {error && <p className="field-error">{error}</p>}

          <div className="logs-list" role="log" aria-live="polite">
            {displayLogs.length === 0 ? (
              <p className="logs-empty">No log entries{filter !== 'all' ? ` matching ${filter.toUpperCase()}` : ''}.</p>
            ) : (
              displayLogs.map((entry) => (
                <div key={entry.id} className={`log-row log-row-${entry.level}`}>
                  <div className="log-row-main">
                    <span className="log-time">{formatLogTime(entry.timestamp)}</span>
                    <span className={`log-level log-level-${entry.level}`}>
                      {entry.level.toUpperCase()}
                    </span>
                    <span className="log-source">[{entry.source}]</span>
                    <span className="log-message">{entry.message}</span>
                  </div>
                  {entry.detail && <pre className="log-detail">{entry.detail}</pre>}
                </div>
              ))
            )}
          </div>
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
