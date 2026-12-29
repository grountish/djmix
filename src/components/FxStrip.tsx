import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { FxSettings, FxType, FxUnit } from '@/types';
import { FX_TYPES, type FxInfo } from '@/audio/engine/fx';
import { amountText, lengthText, stepLength } from './fxText';

interface FxStripProps {
  deck: 'A' | 'B';
  fx: FxSettings;
  playing: boolean;
  /** On its way out in an echo. */
  leaving: boolean;
  onChange: (type: FxType, patch: Partial<FxUnit>) => void;
  onLeave: () => void;
}

/** A press shorter than this, without a drag, is a click: the effect stays on (or goes off). */
const CLICK_MS = 250;
/** Pointer travel for the whole amount, for one step of length, and before a press is a drag. */
const AMOUNT_PIXELS = 130;
const LENGTH_PIXELS = 40;
const DRAG_PIXELS = 4;
/** Amount per wheel notch and arrow key. */
const AMOUNT_STEP = 0.05;

const HOW_TO = 'Click: on or off · Hold: only while pressed · Drag: up for more, sideways for the length';
const LEAVE_TITLE =
  'Takes this track out on its next beat: the last beat echoes away and the deck stops. With Auto on, the next track comes in on that bar line. Click again to take it back';

/** The deck's effects: a pad for each, played with one press, and the way out in an echo. */
export function FxStrip({ deck, fx, playing, leaving, onChange, onLeave }: FxStripProps) {
  const [hovered, setHovered] = useState<FxType | 'leave' | null>(null);
  const info = FX_TYPES.find(({ type }) => type === hovered);
  return (
    <div className="fx-strip" role="group" aria-label={`Deck ${deck} effects`}>
      <div className="fx-head">
        <span className="fx-title">FX</span>
        <span className="fx-hint">
          {info ? (
            <>
              <b>
                {info.label} {lengthText(info, fx[info.type].length, true)}
              </b>{' '}
              {info.hint}
            </>
          ) : hovered === 'leave' ? (
            <>
              <b>Echo out</b> The track leaves on its next beat, in an echo
            </>
          ) : (
            HOW_TO
          )}
        </span>
      </div>
      <div className="fx-row">
        {FX_TYPES.map((info) => (
          <FxPad
            key={info.type}
            deck={deck}
            info={info}
            unit={fx[info.type]}
            onChange={(patch) => onChange(info.type, patch)}
            onHover={(over) => setHovered(over ? info.type : null)}
          />
        ))}
        <button
          className={`fx-leave ${leaving ? 'leaving' : ''}`}
          disabled={!playing && !leaving}
          aria-pressed={leaving}
          title={LEAVE_TITLE}
          onPointerEnter={() => setHovered('leave')}
          onPointerLeave={() => setHovered(null)}
          onClick={onLeave}>
          <span>ECHO</span>
          <span>OUT</span>
        </button>
      </div>
    </div>
  );
}

interface FxPadProps {
  deck: 'A' | 'B';
  info: FxInfo;
  unit: FxUnit;
  onChange: (patch: Partial<FxUnit>) => void;
  onHover: (over: boolean) => void;
}

/** A press under way: where it started, and whether it has become more than a click. */
interface Press {
  x: number;
  y: number;
  at: number;
  amount: number;
  length: number;
  wasOn: boolean;
  dragged: boolean;
}

/**
 * One effect. Pressing it always starts it at once. Let go quickly and it stays on until the
 * next click; hold it, or drag to play its amount and length, and it is on only as long as the
 * press lasts. A drag on a pad that was on already adjusts it and leaves it on.
 */
function FxPad({ deck, info, unit, onChange, onHover }: FxPadProps) {
  const ref = useRef<HTMLButtonElement>(null);
  const press = useRef<Press | null>(null);
  const [pressed, setPressed] = useState(false);
  const latest = useRef({ unit, onChange });
  latest.current = { unit, onChange };

  // Not passive, so the page doesn't scroll under the pad.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const { unit, onChange } = latest.current;
      onChange({ amount: nudge(unit.amount, e.deltaY < 0 ? AMOUNT_STEP : -AMOUNT_STEP) });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const start = (x: number, y: number) => {
    press.current = { x, y, at: performance.now(), amount: unit.amount, length: unit.length, wasOn: unit.on, dragged: false };
    setPressed(true);
    if (!unit.on) onChange({ on: true });
  };
  const end = () => {
    const p = press.current;
    if (!p) return;
    press.current = null;
    setPressed(false);
    const click = !p.dragged && performance.now() - p.at < CLICK_MS;
    if (p.wasOn === click) onChange({ on: false });
  };

  const onPointerDown = (e: PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 || press.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    start(e.clientX, e.clientY);
  };
  const onPointerMove = (e: PointerEvent<HTMLButtonElement>) => {
    const p = press.current;
    if (!p) return;
    const [dx, dy] = [e.clientX - p.x, p.y - e.clientY];
    if (!p.dragged && Math.max(Math.abs(dx), Math.abs(dy)) < DRAG_PIXELS) return;
    p.dragged = true;
    const amount = nudge(p.amount, dy / AMOUNT_PIXELS);
    const length = stepLength(info, p.length, Math.trunc(dx / LENGTH_PIXELS));
    if (amount !== unit.amount || length !== unit.length) onChange({ amount, length });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    const steps: Record<string, () => void> = {
      ArrowUp: () => onChange({ amount: nudge(unit.amount, AMOUNT_STEP) }),
      ArrowDown: () => onChange({ amount: nudge(unit.amount, -AMOUNT_STEP) }),
      ArrowLeft: () => onChange({ length: stepLength(info, unit.length, -1) }),
      ArrowRight: () => onChange({ length: stepLength(info, unit.length, 1) }),
    };
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      if (!e.repeat && !press.current) start(0, 0);
    } else if (steps[e.key]) {
      e.preventDefault();
      steps[e.key]();
    }
  };
  const onKeyUp = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== ' ' && e.key !== 'Enter') return;
    e.preventDefault();
    end();
  };

  const index = info.lengths.indexOf(unit.length);
  return (
    <div className="fx-unit" onPointerEnter={() => onHover(true)} onPointerLeave={() => onHover(false)}>
      <button
        ref={ref}
        className={`fx-pad ${unit.on ? 'on' : ''} ${pressed ? 'pressed' : ''}`}
        aria-pressed={unit.on}
        aria-label={`Deck ${deck} ${info.label}`}
        title={`${info.label}: ${info.hint}.\n${HOW_TO}. The wheel sets the amount without playing it`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={end}
        onPointerCancel={end}
        onLostPointerCapture={end}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onBlur={end}>
        <span className="fx-level">
          <span style={{ height: `${unit.amount * 100}%` }} />
        </span>
        <span className="fx-name">{info.label}</span>
        <span className="fx-amount">{amountText(info.type, unit.amount)}</span>
      </button>
      <div className="fx-length">
        <button aria-label={`Deck ${deck} ${info.label}: shorter`} disabled={index <= 0} onClick={() => onChange({ length: stepLength(info, unit.length, -1) })}>
          ‹
        </button>
        <span title={lengthText(info, unit.length, true)}>{lengthText(info, unit.length)}</span>
        <button
          aria-label={`Deck ${deck} ${info.label}: longer`}
          disabled={index >= info.lengths.length - 1}
          onClick={() => onChange({ length: stepLength(info, unit.length, 1) })}>
          ›
        </button>
      </div>
    </div>
  );
}

/** An amount moved by `by`, in whole hundredths within 0–1. */
function nudge(amount: number, by: number): number {
  return Math.round(Math.min(1, Math.max(0, amount + by)) * 100) / 100;
}
