import type { TempoDirection } from '@/audio/mix/sequencer';

interface QueueOrderProps {
  direction: TempoDirection;
  /** Tracks in the queue. */
  length: number;
  onDirectionChange: (direction: TempoDirection) => void;
  onSmartOrder: () => void;
}

/** The queue's ordering controls: which way the tempo travels, and ordering it that way. */
export function QueueOrder({ direction, length, onDirectionChange, onSmartOrder }: QueueOrderProps) {
  return (
    <>
      <select
        className="toolbar-select"
        value={direction}
        onChange={(e) => onDirectionChange(e.target.value as TempoDirection)}
        title="Which way the set's tempo travels">
        <option value="up">Tempo up</option>
        <option value="down">Tempo down</option>
        <option value="any">Any tempo</option>
      </select>
      <button
        className="toolbar-btn"
        onClick={onSmartOrder}
        disabled={length < 2}
        title="Order the queue for smooth tempo steps and compatible keys">
        Smart order
      </button>
    </>
  );
}
