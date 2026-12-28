import { useState, type DragEvent } from 'react';
import { effectiveAnalysis } from '@/audio/analysis/overrides';
import type { TempoDirection } from '@/audio/mix/sequencer';
import type { Track } from '@/types';
import { TRACK_DRAG_TYPE, formatTime } from './Deck';
import { KeyBadge } from './KeyBadge';
import { PinIcon } from './PinIcon';
import { QueueOrder } from './QueueOrder';

interface QueuePanelProps {
  /** The queued tracks, next one first. */
  tracks: Track[];
  loaded: Record<'A' | 'B', string | null>;
  direction: TempoDirection;
  onDirectionChange: (direction: TempoDirection) => void;
  onSmartOrder: () => void;
  /** Loads a track on the deck that isn't playing. */
  onLoad: (track: Track) => void;
  /** Queues a track right before another one, or last (null); moves it when it is queued already. */
  onPlace: (trackId: string, before: string | null) => void;
  onRemove: (trackId: string) => void;
  onUnpin: () => void;
}

/**
 * The queue pinned beside the track list, so that a set can be put together while browsing:
 * tracks are dropped in where they should play, dragged into another order and taken out.
 */
export function QueuePanel({ tracks, loaded, direction, onDirectionChange, onSmartOrder, onLoad, onPlace, onRemove, onUnpin }: QueuePanelProps) {
  /** Where a dragged track would land: before this row, or after the last one. */
  const [dropAt, setDropAt] = useState<number | null>(null);

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes(TRACK_DRAG_TYPE)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    const row = (e.target as Element).closest<HTMLElement>('[data-index]');
    let at = tracks.length;
    if (row) {
      const box = row.getBoundingClientRect();
      at = Number(row.dataset.index) + (e.clientY < box.top + box.height / 2 ? 0 : 1);
    }
    if (at !== dropAt) setDropAt(at);
  };
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    const trackId = e.dataTransfer.getData(TRACK_DRAG_TYPE);
    const at = dropAt ?? tracks.length;
    setDropAt(null);
    if (!trackId) return;
    e.preventDefault();
    onPlace(trackId, tracks[at]?.id ?? null);
  };

  return (
    <section className="queue-panel" aria-label="Queue">
      <div className="browser-toolbar">
        <span className="toolbar-title">Queue</span>
        <span className="toolbar-count">{tracks.length}</span>
        <span className="toolbar-spacer" />
        <QueueOrder direction={direction} length={tracks.length} onDirectionChange={onDirectionChange} onSmartOrder={onSmartOrder} />
        <button className="queue-pin on" onClick={onUnpin} title="Unpin the queue" aria-label="Unpin the queue">
          <PinIcon />
        </button>
      </div>
      <div
        className={`queue-list ${dropAt !== null ? 'dropping' : ''}`}
        onDragOver={onDragOver}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropAt(null);
        }}
        onDrop={onDrop}>
        {tracks.length === 0 && <div className="browser-empty">Drag tracks here, or use + on a row.</div>}
        {tracks.map((track, index) => {
          const analysis = effectiveAnalysis(track);
          const deck = loaded.A === track.id ? 'a' : loaded.B === track.id ? 'b' : null;
          const title = track.title || track.fileName.replace(/\.[^.]+$/, '');
          return (
            <div
              key={track.id}
              data-index={index}
              className={`queue-row ${dropAt === index ? 'drop-before' : ''} ${dropAt === tracks.length && index === tracks.length - 1 ? 'drop-after' : ''}`}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData(TRACK_DRAG_TYPE, track.id);
                e.dataTransfer.setData('text/plain', title);
                e.dataTransfer.effectAllowed = 'copy';
              }}
              onDragEnd={() => setDropAt(null)}
              onDoubleClick={() => onLoad(track)}>
              <span className="queue-num">{deck ? <span className={`deck-tag deck-tag-${deck}`}>{deck.toUpperCase()}</span> : index + 1}</span>
              {track.artwork ? <img src={track.artwork} alt="" className="row-art" /> : <span className="row-art row-art-empty" />}
              <span className="queue-name" title={track.artist ? `${title} · ${track.artist}` : title}>
                <span className="row-title">{title}</span>
                {track.artist && <span className="queue-artist">{track.artist}</span>}
              </span>
              <span className="queue-bpm">{analysis ? analysis.bpm.toFixed(1) : '…'}</span>
              <span className="queue-key">{analysis?.key && <KeyBadge trackKey={analysis.key} />}</span>
              <span className="queue-time">{formatTime(track.duration)}</span>
              <button className="queue-remove" onClick={() => onRemove(track.id)} title="Remove from the queue" aria-label={`Remove ${title} from the queue`}>
                ×
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}
