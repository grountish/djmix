import { useEffect, useState } from 'react';
import { clampHoldBpm, HOLD_BPM_RANGE, type TempoHold } from '@/store/mixerPrefs';

interface TempoHoldControlProps {
  hold: TempoHold;
  /** Tempo of the playing deck; null when nothing plays. */
  playingBpm: number | null;
  /** The playing track is too far from the held tempo, so it plays at its own. */
  outOfReach: boolean;
  onChange: (hold: Partial<TempoHold>) => void;
}

/**
 * Top-bar tempo hold: with HOLD lit every track plays at the tempo in the box, through every mix.
 * Off, each track plays at its own. The box takes typing, the arrow keys (±1, with shift ±0.1)
 * and a double-click, which copies the tempo playing now.
 */
export function TempoHoldControl({ hold, playingBpm, outOfReach, onChange }: TempoHoldControlProps) {
  const [draft, setDraft] = useState<string | null>(null);
  // A tempo set elsewhere replaces what was being typed.
  useEffect(() => setDraft(null), [hold.bpm]);

  const commit = () => {
    if (draft === null) return;
    const bpm = clampHoldBpm(Number(draft.replace(',', '.')) || undefined);
    if (bpm !== null && bpm !== hold.bpm) onChange({ bpm });
    setDraft(null);
  };

  return (
    <div className={`tempo-hold ${hold.on ? 'on' : ''} ${hold.on && outOfReach ? 'missed' : ''}`}>
      <button
        className="tempo-hold-btn"
        aria-pressed={hold.on}
        onClick={() => onChange({ on: !hold.on })}
        title={
          hold.on && outOfReach
            ? 'The playing track is more than 25% from this tempo, so it plays at its own. Click to stop holding'
            : hold.on
              ? 'Every track is held at this tempo. Click to let each track play at its own again'
              : 'Hold every track at this tempo, through every mix, keeping its key'
        }>
        HOLD
      </button>
      <input
        className="tempo-hold-bpm"
        aria-label="Held tempo in BPM"
        inputMode="decimal"
        value={draft ?? hold.bpm.toFixed(1)}
        title={`Tempo to hold, ${HOLD_BPM_RANGE.min}–${HOLD_BPM_RANGE.max} BPM. Arrow keys: ±1 (with shift ±0.1). Double-click: the tempo playing now`}
        onChange={(e) => setDraft(e.target.value)}
        onFocus={(e) => e.target.select()}
        onBlur={commit}
        onDoubleClick={() => {
          setDraft(null);
          if (playingBpm) onChange({ bpm: playingBpm });
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          else if (e.key === 'Escape') setDraft(null);
          else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            const step = (e.shiftKey ? 0.1 : 1) * (e.key === 'ArrowUp' ? 1 : -1);
            setDraft(null);
            onChange({ bpm: hold.bpm + step });
          }
        }}
      />
    </div>
  );
}
