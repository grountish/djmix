import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from 'react';
import type { FxSettings, FxType, FxUnit } from '@/types';
import { FX_TYPES, type FxInfo } from '@/audio/engine/fx';
import { amountText, lengthText, nextLength, stepLength } from './fxText';
import { arcPath, pointAt, SWEEP } from './knobShape';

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
/** How long a knob shows its amount after it has moved, before the length is back. */
const SHOW_AMOUNT_MS = 900;

const LEAVE_TITLE =
  'Takes this track out on its next beat: the last beat echoes away and the deck stops. With Auto on, the next track comes in on that bar line. Click again to take it back';

/** The deck's effects: a knob and a switch for each, and the way out in an echo. */
export function FxStrip({ deck, fx, playing, leaving, onChange, onLeave }: FxStripProps) {
  return (
    <div className="fx-strip" role="group" aria-label={`Deck ${deck} effects`}>
      <div className="fx-row">
        {FX_TYPES.map((info) => (
          <FxControl key={info.type} deck={deck} info={info} unit={fx[info.type]} onChange={(patch) => onChange(info.type, patch)} />
        ))}
        <button className={`fx-leave ${leaving ? 'leaving' : ''}`} disabled={!playing && !leaving} aria-pressed={leaving} title={LEAVE_TITLE} onClick={onLeave}>
          Echo out
        </button>
      </div>
    </div>
  );
}

interface FxControlProps {
  deck: 'A' | 'B';
  info: FxInfo;
  unit: FxUnit;
  onChange: (patch: Partial<FxUnit>) => void;
}

/** One effect; the wheel sets its amount anywhere over it. */
function FxControl(props: FxControlProps) {
  const ref = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  latest.current = props;

  // Not passive, so the page doesn't scroll under it.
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

  return (
    <div ref={ref} className={`fx-unit ${props.unit.on ? 'on' : ''}`}>
      <FxKnob {...props} />
      <FxSwitch {...props} />
    </div>
  );
}

const SIZE = 46;
const RADIUS = 20;
const CENTRE = SIZE / 2;

/**
 * The ring is the amount: drag up or down (Shift for fine). The middle is the length, and a
 * click takes the next one; while the amount moves, it reads that instead.
 */
function FxKnob({ deck, info, unit, onChange }: FxControlProps) {
  const drag = useRef<{ y: number; amount: number; moved: boolean } | null>(null);
  const showAmount = useJustChanged(unit.amount);
  const angle = SWEEP * (unit.amount - 0.5);
  const [dotX, dotY] = pointAt(CENTRE, CENTRE, RADIUS, angle);
  const length = lengthText(info, unit.length, true);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { y: e.clientY, amount: unit.amount, moved: false };
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const up = d.y - e.clientY;
    if (!d.moved && Math.abs(up) < DRAG_PIXELS) return;
    d.moved = true;
    const amount = nudge(d.amount, (up / AMOUNT_PIXELS) * (e.shiftKey ? 0.25 : 1));
    if (amount !== unit.amount) onChange({ amount });
  };
  const onPointerUp = () => {
    if (drag.current && !drag.current.moved) onChange({ length: nextLength(info, unit.length) });
    drag.current = null;
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const patch: Record<string, Partial<FxUnit>> = {
      ArrowUp: { amount: nudge(unit.amount, AMOUNT_STEP) },
      ArrowDown: { amount: nudge(unit.amount, -AMOUNT_STEP) },
      ArrowLeft: { length: stepLength(info, unit.length, -1) },
      ArrowRight: { length: stepLength(info, unit.length, 1) },
    };
    if (!patch[e.key]) return;
    e.preventDefault();
    onChange(patch[e.key]);
  };

  return (
    <div
      className="fx-knob"
      role="slider"
      tabIndex={0}
      aria-label={`Deck ${deck} ${info.label} amount`}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(unit.amount * 100)}
      aria-valuetext={`${amountText(info.type, unit.amount)}, ${length}`}
      title={`${info.label}: ${amountText(info.type, unit.amount)}, ${length}.\nDrag up or down: how much. Click: the next length`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => (drag.current = null)}
      onKeyDown={onKeyDown}>
      <svg viewBox={`0 0 ${SIZE} ${SIZE}`}>
        <path className="fx-ring" d={arcPath(CENTRE, CENTRE, RADIUS, -SWEEP / 2, SWEEP / 2)} />
        <path className="fx-value" d={arcPath(CENTRE, CENTRE, RADIUS, -SWEEP / 2, angle)} />
        <circle className="fx-cap" cx={CENTRE} cy={CENTRE} r={14.5} />
        <circle className="fx-dot" cx={dotX} cy={dotY} r={2.8} />
      </svg>
      <span className="fx-reading">{showAmount ? amountText(info.type, unit.amount) : lengthText(info, unit.length)}</span>
    </div>
  );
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
 * Pressing it always starts the effect at once. Let go quickly and it stays on until the next
 * click; hold it, or drag to play its amount and length, and it is on only as long as the press
 * lasts. A drag on one that was on already adjusts it and leaves it on.
 */
function FxSwitch({ deck, info, unit, onChange }: FxControlProps) {
  const press = useRef<Press | null>(null);

  const start = (x: number, y: number) => {
    press.current = { x, y, at: performance.now(), amount: unit.amount, length: unit.length, wasOn: unit.on, dragged: false };
    if (!unit.on) onChange({ on: true });
  };
  const end = () => {
    const p = press.current;
    if (!p) return;
    press.current = null;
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
  const isPressKey = (e: KeyboardEvent) => e.key === ' ' || e.key === 'Enter';
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (!isPressKey(e)) return;
    e.preventDefault();
    if (!e.repeat && !press.current) start(0, 0);
  };
  const onKeyUp = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (!isPressKey(e)) return;
    e.preventDefault();
    end();
  };

  return (
    <button
      className="fx-switch"
      aria-pressed={unit.on}
      aria-label={`Deck ${deck} ${info.label}`}
      title={`${info.hint}.\nClick: on or off. Hold: only while pressed; drag meanwhile, up for more, sideways for the length`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      onBlur={end}>
      {info.label}
    </button>
  );
}

/** Whether `value` has changed within the last moment. */
function useJustChanged(value: number): boolean {
  const last = useRef(value);
  const [recent, setRecent] = useState(false);
  useEffect(() => {
    if (last.current === value) return;
    last.current = value;
    setRecent(true);
    const timer = setTimeout(() => setRecent(false), SHOW_AMOUNT_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return recent;
}

/** An amount moved by `by`, in whole hundredths within 0–1. */
function nudge(amount: number, by: number): number {
  return Math.round(Math.min(1, Math.max(0, amount + by)) * 100) / 100;
}
