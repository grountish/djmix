export type LaneTarget = 'outgoing' | 'incoming';
export type LaneControl = 'fader' | 'low' | 'mid' | 'high' | 'filter';

/**
 * One automated control over the transition. Bars are counted from the start of the overlap
 * (negative = before it). Values: fader gain 0–1, EQ in dB (-Infinity = kill), filter knob
 * -1…1. Between two points the value moves along `shape`; it holds after the last one.
 */
export interface Lane {
  target: LaneTarget;
  control: LaneControl;
  points: { bar: number; value: number }[];
  /** 'rise' / 'fall': quarter-sine fades (equal power); 'linear' in dB for EQ, else linear. */
  shape: 'linear' | 'rise' | 'fall';
}

export const KILL = -Infinity;

/** Duration of the bass handover (half a beat), ending exactly on the swap downbeat. */
export const BASS_SWAP_BARS = 1 / 8;
/** Filter knob position the outgoing track is swept to (high-pass around 500 Hz). */
const OUTRO_HIGHPASS = 0.55;
/** The incoming fader rises over this many bars at most (48 s at 120 BPM). */
const MAX_FADE_IN_BARS = 24;
/** …and is at full level this many bars before the blend ends. */
const FADE_IN_SETTLE_BARS = 4;
/**
 * From the swap on, the incoming low band makes up for what its fader still lacks, so the
 * bass hands over at full level while the fader goes on easing the rest of the track in.
 */
const MAX_LOW_COMPENSATION_DB = 6;

/** Bars the incoming fader takes to full level in a blend of `overlapBars`. */
export function fadeInBars(overlapBars: number): number {
  return Math.max(1, Math.min(MAX_FADE_IN_BARS, overlapBars - FADE_IN_SETTLE_BARS));
}

/**
 * EQ blend around the bass swap. The incoming track fades in slowly over most of the blend
 * with its highs and mids eased in; the basslines swap in half a beat right before the swap
 * downbeat, so exactly one deck owns the low end at any time; then the outgoing mids and
 * highs give way and its remainder is filtered and faded out over most of what is left.
 */
export function blendTemplate(overlapBars: number, bassSwapBar: number): Lane[] {
  const length = overlapBars;
  const swap = bassSwapBar;
  const after = length - swap;
  const fadeIn = fadeInBars(length);
  const incomingMid = [
    { bar: 0, value: -9 },
    { bar: swap / 2, value: -9 },
    { bar: swap, value: -4 },
    { bar: swap + after / 4, value: 0 },
  ];
  // The fader's own law (a 'rise' from 0 to 1 over fadeIn bars), inverted for the low band.
  const faderGain = (bar: number) => (bar >= fadeIn ? 1 : Math.sin((Math.PI / 2) * (bar / fadeIn)));
  const lowCompensation = (bar: number) =>
    Math.min(MAX_LOW_COMPENSATION_DB, -20 * Math.log10(Math.max(1e-6, faderGain(bar))));
  const incomingLow = [
    { bar: 0, value: KILL },
    { bar: swap - BASS_SWAP_BARS, value: KILL },
  ];
  for (let bar = swap; bar < fadeIn; bar++) incomingLow.push({ bar, value: lowCompensation(bar) });
  incomingLow.push({ bar: Math.max(swap, fadeIn), value: 0 });

  return [
    { target: 'incoming', control: 'fader', shape: 'rise', points: [{ bar: 0, value: 0 }, { bar: fadeIn, value: 1 }] },
    { target: 'incoming', control: 'high', shape: 'linear', points: [{ bar: 0, value: -6 }, { bar: length / 4, value: 0 }] },
    { target: 'incoming', control: 'mid', shape: 'linear', points: incomingMid },
    // The low bands cross equal-power, so the bass neither dips nor doubles during the swap;
    // the incoming one then holds full level under its still-rising fader.
    { target: 'incoming', control: 'low', shape: 'rise', points: incomingLow },
    {
      target: 'outgoing',
      control: 'low',
      shape: 'fall',
      points: [
        { bar: swap - BASS_SWAP_BARS, value: 0 },
        { bar: swap, value: KILL },
      ],
    },
    {
      target: 'outgoing',
      control: 'high',
      shape: 'linear',
      points: [{ bar: swap / 2, value: 0 }, { bar: swap + after / 2, value: -9 }],
    },
    {
      target: 'outgoing',
      control: 'mid',
      shape: 'linear',
      points: [{ bar: swap, value: 0 }, { bar: swap + (3 * after) / 4, value: -12 }],
    },
    {
      target: 'outgoing',
      control: 'filter',
      shape: 'linear',
      points: [{ bar: swap + after / 2, value: 0 }, { bar: length, value: OUTRO_HIGHPASS }],
    },
    {
      target: 'outgoing',
      control: 'fader',
      shape: 'fall',
      points: [{ bar: swap + after / 4, value: 1 }, { bar: length, value: 0 }],
    },
  ];
}

/**
 * Hand-over for tracks that can't be blended (their beats would never line up): the outgoing
 * track is thinned out over the two bars before the phrase line and stops on it with its last
 * beat ringing on in an echo (see scheduleEchoOut), under the incoming track, which starts there
 * at full level.
 */
export function cutTemplate(): Lane[] {
  return [
    { target: 'outgoing', control: 'filter', shape: 'linear', points: [{ bar: -2, value: 0 }, { bar: 0, value: OUTRO_HIGHPASS }] },
    { target: 'outgoing', control: 'fader', shape: 'fall', points: [{ bar: -1 / 32, value: 1 }, { bar: 0, value: 0 }] },
  ];
}

/** Value of a lane at `bar`. */
export function laneValueAt(lane: Lane, bar: number): number {
  const { points } = lane;
  if (bar <= points[0].bar) return points[0].value;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (bar > b.bar) continue;
    const t = b.bar === a.bar ? 1 : (bar - a.bar) / (b.bar - a.bar);
    return interpolate(lane, a.value, b.value, t);
  }
  return points[points.length - 1].value;
}

const KILL_FLOOR_DB = -60;
/** Gains below this (−240 dB) are numerical residue of a kill. */
const KILL_GAIN = 1e-12;

export function interpolate(lane: Pick<Lane, 'control' | 'shape'>, from: number, to: number, t: number): number {
  const isEq = lane.control === 'low' || lane.control === 'mid' || lane.control === 'high';
  if (lane.shape === 'rise' || lane.shape === 'fall') {
    // Quarter-sine in gain: a rise and a fall over the same span sum to constant power.
    const [a, b] = isEq ? [eqDbToGain(from), eqDbToGain(to)] : [from, to];
    const value = lane.shape === 'rise' ? a + (b - a) * Math.sin((t * Math.PI) / 2) : b + (a - b) * Math.cos((t * Math.PI) / 2);
    if (!isEq) return value;
    // cos(π/2) is 6e-17, not 0: a gain that small is the kill it was meant to be.
    return value > KILL_GAIN ? 20 * Math.log10(value) : KILL;
  }
  if (!isEq) return from + (to - from) * t;
  if (t <= 0) return from;
  if (t >= 1) return to;
  // EQ moves in dB; a kill end point is approached through -60 dB and reached exactly.
  const a = Number.isFinite(from) ? from : KILL_FLOOR_DB;
  const b = Number.isFinite(to) ? to : KILL_FLOOR_DB;
  return a + (b - a) * t;
}

/** EQ value in dB to a gain (kill = 0). */
export function eqDbToGain(db: number): number {
  return Number.isFinite(db) ? Math.pow(10, db / 20) : 0;
}
