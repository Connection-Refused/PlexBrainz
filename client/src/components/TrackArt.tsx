import { useState } from 'react';
import { MusicNoteIcon } from './Icons';

interface TrackArtProps {
  ratingKey: string;
  thumb: string | null;
}

export function TrackArt({ ratingKey, thumb }: TrackArtProps) {
  const [failed, setFailed] = useState(false);

  return (
    <div className="track-art" aria-hidden="true">
      {thumb && !failed ? (
        <img
          src={`/api/library/art/${encodeURIComponent(ratingKey)}`}
          alt=""
          loading="lazy"
          onError={() => setFailed(true)}
        />
      ) : (
        <MusicNoteIcon size={18} />
      )}
    </div>
  );
}
