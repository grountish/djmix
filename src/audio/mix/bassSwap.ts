import type { AudioAnalysis } from '../analysis/types';
import { loopedTrackBar } from './mixPoints';
import type { TransitionPlan } from './planner';
import { BASS_SWAP_BARS, KILL, type Lane, laneValueAt } from './templates';
import { trackClock } from './trackClock';

/** A plan, with what is added to it when kick and bassline swap on their own. */
export type SplitPlan = TransitionPlan & {
  /** Overlap bar where the kicks swap; `bassSwapBar` is then where the basslines do. */
  kickSwapBar?: number;
  /** The LOW lanes of the two basslines; those among `lanes` then move only the kicks. */
  bassLanes?: Lane[];
};

/** How loud a bassline is through its track: mean power per window of 1 / `rate` seconds. */
export interface Bassline {
  rate: number;
  power: Float32Array;
}

/** Shorter blends hand everything over at once. */
const MIN_OVERLAP_BARS = 8;
/** Under a kick, the lows stay within this much of the bars before the swap, bassline included. */
const KICK_PRESENT_DB = 10;
const REFERENCE_BARS = 8;
/** A kick whose mids are pulled down further than this has lost its attack: it goes with them. */
const MIN_KICK_MID_DB = -12;
/** A bassline plays in the bars within this much of its louder ones… */
const BASS_PRESENT_DB = 15;
/** …which are the loudest quarter of the track; quieter than this it has none. */
const MIN_BASSLINE_DB = -50;

/**
 * For two tracks whose basslines play as their own parts (see DeckPlayer.setBass): kick and
 * bassline each swap when it suits them, from the planned swap on and at the latest half-way from
 * there to the end of the blend, before the outgoing track is filtered and faded out.
 *
 * - The outgoing kick drives on under the new bassline for as long as it can.
 * - The outgoing bassline stays until the incoming one starts (`incomingBass`, when known): a
 *   swap to an intro that has only a kick would leave the mix without one.
 */
export function swapBasslineOnly(plan: TransitionPlan, outgoing: AudioAnalysis, incomingBass?: readonly boolean[]): SplitPlan {
  if (plan.kind !== 'blend' || plan.overlapBars < MIN_OVERLAP_BARS) return plan;
  const [out, inc] = (['outgoing', 'incoming'] as const).map((target) => plan.lanes.find((lane) => lane.target === target && lane.control === 'low'));
  if (!out || !inc) return plan;
  const swap = plan.bassSwapBar;
  const room = Math.floor((plan.overlapBars - swap) / 2);
  const kickSwapBar = swap + evenBars(kickBars(plan, outgoing, room));
  const bassSwapBar = swap + (incomingBass ? barsWithoutBass(plan, incomingBass, room) : 0);
  const swapAt = (bar: number) => [holdUntil(out, swap, bar), silentUntil(inc, bar)];
  return {
    ...plan,
    bassSwapBar,
    kickSwapBar,
    lanes: [...plan.lanes.filter((lane) => lane.control !== 'low'), ...swapAt(kickSwapBar)],
    bassLanes: swapAt(bassSwapBar),
  };
}

/** The bars of a track in which its bassline plays. */
export function barsWithBass({ rate, power }: Bassline, analysis: AudioAnalysis): boolean[] {
  const clock = trackClock(analysis);
  const levels = analysis.bars.lowDb.map((_, bar) => {
    const windows = power.subarray(Math.max(0, Math.round(clock.timeOf(bar * 4) * rate)), Math.max(0, Math.round(clock.timeOf(bar * 4 + 4) * rate)));
    return 10 * Math.log10(windows.reduce((sum, p) => sum + p, 0) / Math.max(1, windows.length) + 1e-12);
  });
  const loud = [...levels].sort((a, b) => a - b)[Math.floor(levels.length * 0.75)] ?? -Infinity;
  return levels.map((level) => loud > MIN_BASSLINE_DB && level > loud - BASS_PRESENT_DB);
}

/** Mean power per window of a bassline, over both channels. */
export function measureBassline(audio: Pick<AudioBuffer, 'sampleRate' | 'length' | 'numberOfChannels' | 'getChannelData'>): Bassline {
  const rate = 20;
  const size = audio.sampleRate / rate;
  const power = new Float32Array(Math.ceil(audio.length / size));
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const samples = audio.getChannelData(c);
    for (let i = 0; i < samples.length; i++) power[Math.floor(i / size)] += samples[i] ** 2;
  }
  return { rate, power: power.map((sum) => sum / (size * audio.numberOfChannels)) };
}

/** Whole groups of four bars, or two where there is no room for four: a kick never changes on an odd bar. */
function evenBars(bars: number): number {
  return bars >= 4 ? bars - (bars % 4) : bars - (bars % 2);
}

/** Bars after the swap in which the outgoing kick plays on, up to `room`. */
function kickBars(plan: TransitionPlan, { bars, phrases }: AudioAnalysis, room: number): number {
  const trackBar = (bar: number) => Math.floor(loopedTrackBar(plan.outgoingLoop, plan.outgoingStartBar + bar));
  const swap = plan.bassSwapBar;
  const before = Array.from({ length: REFERENCE_BARS }, (_, i) => bars.lowDb[trackBar(swap - 1 - i)] ?? -Infinity).sort((a, b) => a - b);
  const floor = before[REFERENCE_BARS >> 1] - KICK_PRESENT_DB;
  const mid = plan.lanes.find((lane) => lane.target === 'outgoing' && lane.control === 'mid');
  const hasKick = (bar: number) => {
    const at = trackBar(bar);
    const phrase = phrases.find(({ startBar, bars: length }) => at >= startBar && at < startBar + length);
    return !!phrase?.hasKick && bars.lowDb[at] >= floor && (!mid || laneValueAt(mid, bar + 1) >= MIN_KICK_MID_DB);
  };
  let kick = 0;
  while (kick < room && hasKick(swap + kick)) kick++;
  return kick;
}

/** Bars after the swap until the incoming bassline starts for good (two bars running), up to `room`. */
function barsWithoutBass(plan: TransitionPlan, bass: readonly boolean[], room: number): number {
  const plays = (bar: number) => bass[Math.floor(loopedTrackBar(plan.incomingLoop, plan.incomingStartBar + bar))];
  let bars = 0;
  while (bars < room && !(plays(plan.bassSwapBar + bars) && plays(plan.bassSwapBar + bars + 1))) bars++;
  return bars;
}

/** The outgoing lows as planned, but their kill comes on `bar` instead of on the swap. */
function holdUntil(lane: Lane, swap: number, bar: number): Lane {
  if (bar === swap) return lane;
  const open = lane.points.filter((point) => point.bar <= swap - BASS_SWAP_BARS && point.value !== KILL);
  const level = open[open.length - 1]?.value ?? 0;
  return { ...lane, points: [...open, { bar: bar - BASS_SWAP_BARS, value: level }, { bar, value: KILL }] };
}

/** The incoming lows as planned from `bar` on; none of them before. */
function silentUntil(lane: Lane, bar: number): Lane {
  return {
    ...lane,
    points: [
      { bar: 0, value: KILL },
      { bar: bar - BASS_SWAP_BARS, value: KILL },
      { bar, value: laneValueAt(lane, bar) },
      ...lane.points.filter((point) => point.bar > bar),
    ],
  };
}
