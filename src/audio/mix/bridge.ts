import type { AudioAnalysis } from '../analysis/types';
import { loopedTrackBar, type MixTiming, type OutgoingLoop, phraseGrid } from './mixPoints';
import type { TransitionPlan } from './planner';
import type { PartLane, SplitPlan } from './splitPlan';
import { BASS_SWAP_BARS, KILL, type Lane, type LaneTarget } from './templates';
import { trackClock } from './trackClock';
import { ATTACK_RATE, barLevels, levelBetween, loudLevel, type TrackLevels } from './trackLevels';

/**
 * How two songs are joined that would talk over each other in a blend: only their drums overlap.
 *
 * - 'break': the outgoing music stops at the end of a phrase. Eight bars of drums and bass follow,
 *   four of the outgoing track on a loop and four of the incoming one, whose music then starts.
 * - 'drums': the incoming drums take over under the outgoing music, which plays its phrase to the
 *   end; there the whole incoming track takes over. No bar goes without music.
 */
export type BridgeStyle = 'break' | 'drums';

export const BRIDGE_STYLES: { style: BridgeStyle; label: string }[] = [
  { style: 'break', label: 'Drum break' },
  { style: 'drums', label: 'Drums first' },
];

/** A track taken apart. */
export interface SplitTrack {
  analysis: AudioAnalysis;
  levels: TrackLevels;
}

export interface BridgeOptions {
  style: BridgeStyle;
  timing: MixTiming;
  /** First outgoing bar the mix can still start on. */
  earliestBar: number;
  /** The user's choice of outgoing bar to start on. */
  startBar?: number;
}

const PHRASE_BARS = 8;
/** Length of either bridge, and of the half of it that belongs to one track's kick and bass. */
const BRIDGE_BARS = 8;
const HALF_BARS = 4;
/** The incoming drums' loop: twice under the bridge, then the track itself starts on the third. */
const DRUM_LOOP_BARS = 4;

/** Voices and instruments this much under the track's loud bars are still in the foreground. */
const FOREGROUND_DB = 12;
/** Two songs in the foreground for this many bars of a blend are too much… */
const SHARED_BARS = 4;
/** …and two voices for this many. */
const SHARED_VOICE_BARS = 2;
/** Drums within this much of their louder bars can carry the bridge. */
const DRUMS_PRESENT_DB = 8;
/** …when those are this close to the track's loud bars: a track without drums has none to offer. */
const DRUMS_AUDIBLE_DB = 14;
/** The track is fading out, or over, from where it stays this much under its loud bars. */
const FADING_DB = 6;
/** Drums this much weaker than those a phrase earlier aren't what the incoming track starts on. */
const WEAKER_DRUMS_DB = 3;
/** Auto stops the outgoing music at most this many bars before it ends by itself. */
const END_WINDOW_BARS = 24;

/** Length of the fades at a cut, in bars: no click, and still on the one. */
const CUT_BARS = 1 / 16;
/** The incoming drums come up fast to here, then slowly to full level by the kick swap. */
const DRUMS_IN = 0.45;
/** The outgoing drums are gone this many bars before the bridge ends. */
const DRUMS_OUT_EARLY = 0.5;

/** A split track bar by bar (dB), and what its louder bars reach. */
interface Profile extends SplitTrack {
  drums: number[];
  bass: number[];
  music: number[];
  voice: number[];
  whole: number[];
  loud: number;
  /** The bar from which the track is fading out, or over. */
  fades: number;
  /** How its drums sit on its grid, all through the track (see pattern): their snap, their body. */
  hits: Float32Array[];
}

/** Plans are made anew several times a second, for the same two tracks. */
const profiles = new WeakMap<AudioAnalysis, Profile>();

function profile(track: SplitTrack): Profile {
  const { analysis, levels } = track;
  const known = profiles.get(analysis);
  if (known?.levels === levels) return known;
  const of = (...parts: Float32Array[]) => barLevels(analysis, ...parts);
  const whole = of(levels.drums, levels.bass, levels.music);
  const loud = loudLevel(whole);
  const fades = whole.map((level) => level >= loud - FADING_DB).lastIndexOf(true) + 1;
  const drums = of(levels.drums);
  const played = drummed({ drums, loud });
  const some = whole.flatMap((_, bar) => (played[bar] && bar % Math.ceil(whole.length / PATTERN_BARS) === 0 ? [bar] : []));
  const made = { ...track, drums, bass: of(levels.bass), music: of(levels.music), voice: of(levels.voice), whole, loud, fades, hits: [0, 1].map((kind) => pattern(track, kind, some)) };
  profiles.set(analysis, made);
  return made;
}

/** Whether the planned blend would have both songs in the foreground at once. */
export function songsClash(plan: TransitionPlan, outgoing: SplitTrack, incoming: SplitTrack): boolean {
  const [out, inc] = [profile(outgoing), profile(incoming)];
  const shared = (part: 'music' | 'voice') => {
    const [a, b] = [foreground(out, part), foreground(inc, part)];
    return Array.from({ length: plan.overlapBars }, (_, bar) => bar).filter(
      (bar) => a[Math.floor(loopedTrackBar(plan.outgoingLoop, plan.outgoingStartBar + bar))] && b[Math.floor(loopedTrackBar(plan.incomingLoop, plan.incomingStartBar + bar))],
    ).length;
  };
  return shared('music') >= SHARED_BARS || shared('voice') >= SHARED_VOICE_BARS;
}

/**
 * The bridge in place of a planned blend, at the tempos planned for it; in the other style where
 * the chosen one doesn't fit, which is still one song at a time. Where neither does, a break on
 * drums from an earlier part of the outgoing track; where that has had none so far, the incoming
 * drums under it all the same. Null when neither track has any to offer, or when the beats don't
 * line up well enough for a blend either.
 */
export function bridgePlan(plan: TransitionPlan, from: SplitTrack, to: SplitTrack, options: BridgeOptions): SplitPlan | null {
  if (plan.kind !== 'blend') return null;
  return (
    planStyle(plan, from, to, options) ??
    planStyle(plan, from, to, { ...options, style: options.style === 'break' ? 'drums' : 'break' }) ??
    lentDrums(plan, from, to, { ...options, style: 'break' }) ??
    planStyle(plan, from, to, { ...options, style: 'drums' }, false)
  );
}

function planStyle(plan: TransitionPlan, from: SplitTrack, to: SplitTrack, options: BridgeOptions, onDrums = true): SplitPlan | null {
  const [outgoing, incoming] = [profile(from), profile(to)];
  const entry = entryBar(incoming, plan.incomingStartBar + plan.overlapBars);
  const exit = entry === null ? null : exitBar(outgoing, options, onDrums);
  return entry === null || !exit ? null : drumBridge(plan, outgoing, incoming, exit, entry, options);
}

/**
 * The break for tracks that lack drums where it needs them. An outgoing track that is fading out,
 * or in a part without drums, jumps back to its last full ones, of which only the drums (and the
 * bassline) are heard. Under an incoming track that starts without drums they run on for the
 * whole bridge, and it plays from its first note.
 */
function lentDrums(plan: TransitionPlan, from: SplitTrack, to: SplitTrack, options: BridgeOptions): SplitPlan | null {
  const [outgoing, incoming] = [profile(from), profile(to)];
  const last = plan.incomingStartBar + plan.overlapBars;
  const entry = entryBar(incoming, last);
  // The incoming drums take over half-way, if there are any.
  const exit = exitBar(outgoing, options) ?? lateExit(outgoing, options, entry === null ? BRIDGE_BARS : HALF_BARS);
  if (!exit) return null;
  if (entry !== null) return drumBridge(plan, outgoing, incoming, exit, entry, options);
  const opening = openingBar(incoming, last);
  if (opening === null) return null;
  const { incomingLoop: _, ...bridge } = drumBridge(plan, outgoing, incoming, exit, opening, options);
  return {
    ...bridge,
    bassSwapBar: 0,
    kickSwapBar: BRIDGE_BARS,
    lanes: [...neutral('outgoing'), ...neutral('incoming'), fader('incoming', [[0, 1]]), fader('outgoing', [[HALF_BARS, 1], [BRIDGE_BARS - DRUMS_OUT_EARLY, 0]])],
    partLanes: [
      kick('outgoing', BRIDGE_BARS),
      kick('incoming', BRIDGE_BARS),
      leaves('music', 0, CUT_BARS),
      leaves('bass', 0, CUT_BARS),
      openLows('outgoing'),
      openLows('incoming'),
    ],
  };
}

/** A bar for the outgoing music to stop on, and the drums that play on from there. */
interface Exit {
  bar: number;
  loop: OutgoingLoop;
}

function drumBridge(plan: TransitionPlan, outgoing: Profile, incoming: Profile, exit: Exit, entry: number, options: BridgeOptions): SplitPlan {

  const isBreak = options.style === 'break';
  const start = isBreak ? exit.bar : exit.bar - BRIDGE_BARS;
  // Mix now begins its tempo change at once and may run on into the overlap; Auto has it done.
  const rampStart = Math.max(start - plan.tempo.outgoingRampBars, options.timing === 'now' ? Math.min(start, Math.ceil(options.earliestBar * 4) / 4) : -Infinity);
  const swap = HALF_BARS;
  const lag = drumLag(outgoing, exit.loop.startBar, Math.min(PHRASE_BARS, exit.loop.bars), incoming, entry, DRUM_LOOP_BARS);
  return {
    kind: 'blend',
    bridge: options.style,
    tempo: { ...plan.tempo, outgoingRampBars: Math.min(plan.tempo.outgoingRampBars, start + BRIDGE_BARS - rampStart) },
    overlapBars: BRIDGE_BARS,
    outgoingStartBar: start,
    outgoingRampStartBar: rampStart,
    incomingStartBar: entry,
    bassSwapBar: isBreak ? swap : BRIDGE_BARS,
    kickSwapBar: swap,
    ...(isBreak ? { outgoingLoop: exit.loop } : {}),
    incomingLoop: { startBar: entry, bars: DRUM_LOOP_BARS, repeats: BRIDGE_BARS / DRUM_LOOP_BARS },
    incomingLagBeats: lag,
    // Their keys never sound together.
    incomingSemitones: 0,
    harmonic: plan.harmonic,
    echoOutBar: isBreak ? 0 : BRIDGE_BARS,
    lanes: [
      ...neutral('outgoing'),
      ...neutral('incoming'),
      fader('incoming', [[0, 0], [1, DRUMS_IN], [swap, 1]]),
      fader('outgoing', isBreak ? [[swap, 1], [BRIDGE_BARS - DRUMS_OUT_EARLY, 0]] : [[BRIDGE_BARS - CUT_BARS, 1], [BRIDGE_BARS, 0]]),
    ],
    partLanes: [
      kick('outgoing', swap),
      kick('incoming', swap),
      ...(isBreak
        ? [leaves('music', 0, CUT_BARS), leaves('bass', swap, BASS_SWAP_BARS), enters('bass', swap, BASS_SWAP_BARS)]
        : [drumsLeave(swap), stays('bass'), enters('bass', BRIDGE_BARS, CUT_BARS)]),
      enters('music', BRIDGE_BARS, CUT_BARS),
      openLows('outgoing'),
      openLows('incoming'),
    ],
    warnings: plan.warnings.filter((warning) => !warning.startsWith('Keys clash')),
  };
}

/** The bars in which a track's voices and instruments, or its voices alone, are in the foreground. */
function foreground(track: Profile, part: 'music' | 'voice' = 'music'): boolean[] {
  return track[part].map((level) => level >= track.loud - FOREGROUND_DB);
}

/** The bars in which a track's drums can carry a bridge. */
function drummed({ drums, loud }: Pick<Profile, 'drums' | 'loud'>): boolean[] {
  const loudDrums = loudLevel(drums);
  return drums.map((level) => loudDrums >= loud - DRUMS_AUDIBLE_DB && level >= loudDrums - DRUMS_PRESENT_DB);
}

const all = (flags: boolean[], from: number, count: number) => from >= 0 && from + count <= flags.length && flags.slice(from, from + count).every(Boolean);

/**
 * Where the incoming track starts, its first bars being the drum loop: the last phrase line before
 * its music begins, or the one before that when its drums are stronger there. The first line with
 * drums when the music begins without them. Null when the planned blend would have ended (`last`)
 * before any of these: an intro of drums that long is there to be blended.
 */
function entryBar(track: Profile, last: number): number | null {
  const drums = drummed(track);
  const music = foreground(track);
  const first = music.findIndex((plays, bar) => plays && music[bar + 1]);
  const phase = phrasePhase(track, Math.max(0, first));
  const lines = drums.map((_, bar) => bar).filter((bar) => (bar % PHRASE_BARS === phase || bar === 0) && bar <= last && all(drums, bar, DRUM_LOOP_BARS));
  const strength = (bar: number) => Math.min(...track.drums.slice(bar, bar + DRUM_LOOP_BARS));
  const [line, before] = lines.filter((bar) => bar <= first && first - bar < 2 * PHRASE_BARS).reverse();
  if (line === undefined) return lines.find((bar) => bar > first) ?? null;
  return before !== undefined && strength(line) < strength(before) - WEAKER_DRUMS_DB ? before : line;
}

/**
 * Where an incoming track without drums starts: the phrase line its first voice or instrument is
 * on or after. Null when that comes later than the planned blend would have ended (`last`).
 */
function openingBar(track: Profile, last: number): number | null {
  const first = foreground(track).indexOf(true);
  if (first < 0 || first > last) return null;
  const phase = phrasePhase(track, first);
  return first < phase ? 0 : first - ((first - phase) % PHRASE_BARS);
}

/**
 * The outgoing bar on which its music stops, with drums right before it (unless `onDrums` is
 * false). Auto: the last good one before the track fades or its music ends by itself. Mix now, or
 * a bar the user chose: the best one close by.
 */
function exitBar(track: Profile, { style, timing, earliestBar, startBar }: BridgeOptions, onDrums = true): Exit | null {
  const { whole } = track;
  const drums = drummed(track);
  const ends = Math.min(track.fades, foreground(track).lastIndexOf(true) + PHRASE_BARS);
  // The bridge of 'drums' runs up to the exit, that of 'break' starts on it.
  const before = style === 'drums' ? BRIDGE_BARS : 0;
  const earliest = Math.ceil(earliestBar) + before;

  const pick = (from: number, to: number, distance: (bar: number) => number) => {
    let best: { bar: number; loopBars: number; cost: number } | null = null;
    for (let bar = Math.max(from, earliest); bar <= Math.min(to, whole.length); bar++) {
      const intoPhrase = (bar - phrasePhase(track, bar) + PHRASE_BARS) % PHRASE_BARS;
      if (intoPhrase % HALF_BARS !== 0) continue;
      const loopBars = [PHRASE_BARS, HALF_BARS].find((bars) => bar >= bars && (!onDrums || all(drums, bar - bars, bars)));
      if (!loopBars) continue;
      const cost = distance(bar) + (intoPhrase === 0 ? 0 : 1) + (loopBars === PHRASE_BARS ? 0 : 0.25) + (singsAcross(track, bar) ? 0.5 : 0);
      if (!best || cost < best.cost) best = { bar, loopBars, cost };
    }
    return best && { bar: best.bar, loop: { startBar: best.bar - best.loopBars, bars: best.loopBars } };
  };
  const wanted = startBar === undefined ? undefined : startBar + before;
  return (
    (wanted !== undefined ? pick(wanted - HALF_BARS, wanted + HALF_BARS, (bar) => Math.abs(bar - wanted) / HALF_BARS) : null) ??
    (timing === 'end' ? pick(ends - END_WINDOW_BARS, ends, (bar) => (ends - bar) / (2 * PHRASE_BARS)) : null) ??
    pick(earliest, earliest + PHRASE_BARS - 1, (bar) => (bar - earliest) / PHRASE_BARS)
  );
}

/**
 * The bar a track stops on that has no drums right before any: soon, on a phrase line if there is
 * one. A track already fading out is let go of on the next bar, whichever that is. It goes on with
 * its last full drums, a phrase of them or `atLeast` that many bars; null when it has had none.
 */
function lateExit(track: Profile, { timing, earliestBar, startBar }: BridgeOptions, atLeast: number): Exit | null {
  const drums = drummed(track);
  const ends = Math.min(track.fades, foreground(track).lastIndexOf(true) + 1);
  const earliest = Math.max(Math.ceil(earliestBar), startBar ?? (timing === 'end' ? ends - PHRASE_BARS : 0));
  const costs = Array.from({ length: PHRASE_BARS }, (_, i) => earliest + i).flatMap((bar) => {
    const intoPhrase = (bar - phrasePhase(track, bar) + PHRASE_BARS) % PHRASE_BARS;
    if (bar > track.whole.length || (bar < ends && intoPhrase % HALF_BARS !== 0)) return [];
    const faded = Math.max(0, bar - Math.max(earliest, ends)) / 2;
    return [{ bar, cost: (bar - earliest) / PHRASE_BARS + faded + (bar >= ends || intoPhrase === 0 ? 0 : 1) + (bar < ends && singsAcross(track, bar) ? 0.5 : 0) }];
  });
  if (costs.length === 0) return null;
  const { bar } = costs.reduce((best, next) => (next.cost < best.cost ? next : best));
  const lines = drums.map((_, from) => from).filter((from) => from <= bar - BRIDGE_BARS && (from - phrasePhase(track, from) + PHRASE_BARS) % HALF_BARS === 0);
  const from = [BRIDGE_BARS, atLeast].flatMap((bars) => lines.filter((line) => all(drums, line, bars)).slice(-1))[0];
  return from === undefined ? null : { bar, loop: { startBar: from, bars: bar - from } };
}

/** Whether a voice sounds right through the bar line, half a beat to either side. */
function singsAcross({ analysis, levels, loud }: Profile, bar: number): boolean {
  const clock = trackClock(analysis);
  return [-0.5, 0].every((beat) => levelBetween(clock.timeOf(bar * 4 + beat), clock.timeOf(bar * 4 + beat + 0.5), levels.voice) >= loud - FOREGROUND_DB);
}

/** Bars on either side in which the parts are looked at for where phrases start. */
const PHASE_WINDOW_BARS = 32;
/** A part counts for at most this big a change from one bar to the next… */
const MAX_CHANGE_DB = 12;
/** …and is as good as silent this much under the loud bars. */
const SILENT_DB = 30;
/** Phrases start where the parts say when they are this much clearer about it than for the next best. */
const CLEAR_PHASE = 1.25;

/**
 * Which bars (mod 8) phrases start on around `bar`: those where voices, instruments, bass and
 * drums come and go most, each heard on its own; the analysed grid when that isn't clear.
 */
function phrasePhase({ analysis, drums, bass, music, voice, loud, fades }: Profile, bar: number): number {
  const change = new Array<number>(PHRASE_BARS).fill(0);
  for (const part of [drums, bass, music, voice]) {
    const level = (i: number) => Math.max(part[i], loud - SILENT_DB);
    const to = Math.min(fades - 1, bar + PHASE_WINDOW_BARS);
    for (let i = Math.max(1, bar - PHASE_WINDOW_BARS); i <= to; i++) change[i % PHRASE_BARS] += Math.min(MAX_CHANGE_DB, Math.abs(level(i) - level(i - 1)));
  }
  const [best, next] = [...change.keys()].sort((a, b) => change[b] - change[a]);
  if (change[best] >= CLEAR_PHASE * change[next]) return best;
  const grid = phraseGrid(analysis.phrases);
  return (grid.lines.filter((line) => line <= bar).pop() ?? grid.lines[0]) % PHRASE_BARS;
}

/** Steps per beat the drum patterns are compared in: about a millisecond each. */
const STEPS = 480;
/** Drums are never this far (in steps) off their grid; a match there is another drum. */
const MAX_LAG_STEPS = 40;
/** Patterns less alike than this say nothing about who is late… */
const MIN_MATCH = 0.3;
/** …and the grids are good: a shift all the way to MAX_LAG_STEPS has to match this much better than none. */
const LAG_DOUBT = 0.3;
/** Two takes of one hit are never the same to the millisecond: hits this many steps apart still match a little. */
const HIT_STEPS = 8;
/** Bars, spread over the track, that tell how its drums sit on its grid. */
const PATTERN_BARS = 32;

/**
 * How much later (in beats) the incoming drums hit than the outgoing ones, each against its grid.
 * Compared are the tracks as a whole, by the snap and the body of their drums, then the bars that
 * will play with the rest of their own track, by the body: a clap with a run-up in just these bars
 * must not pull the kick off the beat.
 */
function drumLag(outgoing: Profile, outBar: number, outBars: number, incoming: Profile, inBar: number, inBars: number): number {
  const own = (track: Profile, from: number, count: number) => lagOf([track.hits[1]], [pattern(track, 1, Array.from({ length: count }, (_, i) => from + i))]);
  return (lagOf(outgoing.hits, incoming.hits) + own(incoming, inBar, inBars) - own(outgoing, outBar, outBars)) / STEPS;
}

/** By how many steps the patterns `b` come later than `a`; 0 when they aren't alike. */
function lagOf(a: Float32Array[], b: Float32Array[]): number {
  let best = { lag: 0, match: MIN_MATCH };
  for (let lag = -MAX_LAG_STEPS; lag <= MAX_LAG_STEPS; lag++) {
    let match = 0;
    a.forEach((pattern, k) => pattern.forEach((v, i) => (match += (v * b[k][(i + lag + b[k].length) % b[k].length]) / a.length)));
    match -= LAG_DOUBT * (lag / MAX_LAG_STEPS) ** 2;
    if (match > best.match) best = { lag, match };
  }
  return best.lag;
}

/** The drum hits of a bar, averaged over some, as a unit vector around their mean. */
function pattern({ analysis, levels }: SplitTrack, kind: number, bars: number[]): Float32Array {
  const attacks = levels.attacks[kind];
  const clock = trackClock(analysis);
  const steps = new Float32Array(4 * STEPS);
  for (const bar of bars) {
    for (let beat = 0; beat < 4; beat++) {
      const [from, to] = [clock.timeOf(bar * 4 + beat) * ATTACK_RATE, clock.timeOf(bar * 4 + beat + 1) * ATTACK_RATE];
      // Every moment goes to its step: a hit lasts no longer than one, and none may be skipped.
      for (let i = Math.max(0, Math.ceil(from)); i < Math.min(to, attacks.length); i++) steps[beat * STEPS + Math.floor(((i - from) / (to - from)) * STEPS)] += attacks[i];
    }
  }
  const near = Array.from({ length: 2 * HIT_STEPS + 1 }, (_, i) => i - HIT_STEPS);
  const smooth = steps.map((_, i) => near.reduce((sum, d) => sum + steps[(i + d + steps.length) % steps.length] * (HIT_STEPS + 1 - Math.abs(d)), 0));
  const mean = smooth.reduce((sum, v) => sum + v, 0) / smooth.length;
  const size = Math.sqrt(smooth.reduce((sum, v) => sum + (v - mean) ** 2, 0)) || 1;
  return smooth.map((v) => (v - mean) / size);
}

const points = (list: [number, number][]) => list.map(([bar, value]) => ({ bar, value }));

function fader(target: LaneTarget, list: [number, number][]): Lane {
  return { target, control: 'fader', shape: 'linear', points: points(list) };
}

/** Knobs turned by hand go back to the middle. */
function neutral(target: LaneTarget): Lane[] {
  return (['mid', 'high', 'filter'] as const).map((control) => ({ target, control, shape: 'linear', points: points([[0, 0]]) }));
}

/** The lows of the drums, handed over right before `swap`. */
function kick(target: LaneTarget, swap: number): PartLane {
  const list: [number, number][] = target === 'outgoing' ? [[swap - BASS_SWAP_BARS, 0], [swap, KILL]] : [[0, KILL], [swap - BASS_SWAP_BARS, KILL], [swap, 0]];
  return { target, part: 'drums', control: 'low', shape: target === 'outgoing' ? 'fall' : 'rise', points: points(list) };
}

function leaves(part: PartLane['part'], bar: number, over: number): PartLane {
  return { target: 'outgoing', part, control: 'fader', shape: 'fall', points: points([[bar - over, 1], [bar, 0]]) };
}

function enters(part: PartLane['part'], bar: number, over: number): PartLane {
  return { target: 'incoming', part, control: 'fader', shape: 'rise', points: points([[0, 0], [bar - over, 0], [bar, 1]]) };
}

/** All of an outgoing part, whatever was cut by hand. */
function stays(part: PartLane['part']): PartLane {
  return { target: 'outgoing', part, control: 'fader', shape: 'linear', points: points([[0, 1]]) };
}

function openLows(target: LaneTarget): PartLane {
  return { target, part: 'music', control: 'low', shape: 'linear', points: points([[0, 0]]) };
}

/** What is left of the outgoing drums without their kick goes out slowly, under the music. */
function drumsLeave(from: number): PartLane {
  return { target: 'outgoing', part: 'drums', control: 'fader', shape: 'linear', points: points([[from, 1], [BRIDGE_BARS - 1, 0]]) };
}
