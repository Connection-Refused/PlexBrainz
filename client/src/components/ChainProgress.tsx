import type { ChainStepEvent } from '../../../shared/types';
import { SparkChainIcon } from './Icons';

interface ChainProgressProps {
  currentCount: number;
  targetLimit: number;
  events: ChainStepEvent[];
  onCancel: () => void;
}

export function ChainProgress({
  currentCount,
  targetLimit,
  events,
  onCancel,
}: ChainProgressProps) {
  const latest = events[events.length - 1];

  return (
    <section className="panel chain-progress-panel">
      <div className="progress-header">
        <div>
          <h2 className="panel-heading" style={{ marginBottom: '0.2rem' }}>
            <SparkChainIcon size={17} /> Chaining Similar Tracks…
          </h2>
          <p className="field-hint">
            {latest?.message || 'Querying ListenBrainz and matching against your local Plex library…'}
          </p>
        </div>

        <button type="button" className="btn btn-danger btn-sm" onClick={onCancel}>
          Stop &amp; Keep Draft
        </button>
      </div>

      <progress
        className="plex-progress"
        value={currentCount}
        max={Math.max(1, targetLimit)}
        aria-label={`Playlist chaining progress: ${currentCount} of ${targetLimit} tracks`}
      />
      <p className="field-hint" style={{ marginTop: '0.45rem' }}>
        {currentCount} of {targetLimit} tracks added locally in SQLite
      </p>

      {events.length > 0 && (
        <ol className="chain-log" aria-label="Recent chaining steps">
          {events.slice(-8).map((ev, index) => (
            <li key={`${ev.type}-${ev.currentCount}-${index}`}>
              <span>{ev.message}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
