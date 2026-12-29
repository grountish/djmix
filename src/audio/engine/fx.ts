import { clamp, settleHighpass } from './curves';
import {
  createEchoStage,
  createFlangerStage,
  createGateStage,
  createPhaserStage,
  createReverbStage,
  createRollStage,
  type EchoStage,
  feedbackLagSeconds,
  type FlangerStage,
  type GateStage,
  lfoPhase,
  MAX_ECHO_SECONDS,
  MAX_ROLL_SECONDS,
  measureFeedbackLag,
  type PhaserStage,
  rest,
  type ReverbStage,
  type RollStage,
  setLfoHz,
  startLfo,
  stopLfo,
  wake,
} from './fxNodes';

/**
 * Channel effects, in series, after the channel's faders: a tail rings on whichever way the
 * track is taken out. Any number can run at once. All but the reverb follow the deck's tempo.
 */
export type FxType = 'echo' | 'reverb' | 'roll' | 'gate' | 'flanger' | 'phaser';

export interface FxUnit {
  /** Off, a running tail still decays. */
  on: boolean;
  /** 0–1; what it does is up to the effect (see FX_TYPES), and more is always more of it. */
  amount: number;
  /** Beats per repeat, slice or sweep; for the reverb the seconds its tail lasts. */
  length: number;
}

export type FxSettings = Record<FxType, FxUnit>;

export interface FxInfo {
  type: FxType;
  label: string;
  /** What `length` counts. */
  unit: 'beats' | 'seconds';
  lengths: number[];
  /** What the effect does and what more amount means, for the UI. */
  hint: string;
}

export const FX_TYPES: FxInfo[] = [
  { type: 'echo', label: 'Echo', unit: 'beats', lengths: [0.25, 0.5, 0.75, 1, 2], hint: 'Repeats on the beat. All the way up, only the repeats are left' },
  { type: 'reverb', label: 'Reverb', unit: 'seconds', lengths: [1, 2.5, 6], hint: 'Puts the track in a room. All the way up, it washes away' },
  { type: 'roll', label: 'Roll', unit: 'beats', lengths: [0.125, 0.25, 0.5, 1, 2, 4], hint: 'Repeats the last slice while the track runs on. More thins it out' },
  { type: 'gate', label: 'Gate', unit: 'beats', lengths: [0.25, 0.5, 1, 2], hint: 'Chops the track in time. More cuts deeper' },
  { type: 'flanger', label: 'Flanger', unit: 'beats', lengths: [4, 8, 16, 32], hint: 'A jet sweep, once per length, bass untouched' },
  { type: 'phaser', label: 'Phaser', unit: 'beats', lengths: [1, 2, 4, 8, 16], hint: 'A softer, liquid sweep, once per length, bass untouched' },
];

export function defaultFx(): FxSettings {
  return {
    echo: { on: false, amount: 0.5, length: 0.5 },
    reverb: { on: false, amount: 0.5, length: 2.5 },
    roll: { on: false, amount: 0, length: 0.5 },
    gate: { on: false, amount: 1, length: 0.5 },
    flanger: { on: false, amount: 0.7, length: 16 },
    phaser: { on: false, amount: 0.7, length: 4 },
  };
}

/** `value` as effect settings: anything missing or out of range falls back to the default. */
export function sanitizeFx(value: unknown): FxSettings {
  const saved = (value ?? {}) as Partial<Record<FxType, Partial<FxUnit>>>;
  const fx = defaultFx();
  for (const { type, lengths } of FX_TYPES) {
    const { amount, length } = saved[type] ?? {};
    if (typeof amount === 'number' && Number.isFinite(amount)) fx[type].amount = clamp(amount, 0, 1);
    if (lengths.includes(length as number)) fx[type].length = length as number;
  }
  return fx;
}

/** Where the deck's beats fall on the audio clock (beat 0 = its first downbeat). */
export interface DeckBeats {
  beatAt(ctxTime: number): number;
  timeOf(beat: number): number;
}

export interface ChannelFx {
  ctx: BaseAudioContext;
  roll: RollStage;
  gate: GateStage;
  flanger: FlangerStage;
  phaser: PhaserStage;
  echo: EchoStage;
  reverb: ReverbStage;
  settings: FxSettings;
  bpm: number;
  /** The slice the roll repeats, once engaged: from this clock time on, this long. */
  rolling: { from: number; seconds: number; length: number } | null;
  /** The echo time the taps are set to. */
  echoLength: number;
  /** The clock time the deck leaves (or left) at in an echo. */
  leavingAt: number | null;
  /** Until this clock time an echo-out may still ring, whatever the settings say. */
  busyUntil: number;
}

/** Time constants: knob moves (no zipper noise), and a tempo change on the echo (glides). */
const SMOOTHING = 0.012;
const DELAY_SMOOTHING = 0.03;
/** On/off cuts that must land on the beat take this long: fast, but not a click. */
const CUT_SECONDS = 0.004;
/** Lead for a change that starts at an exact time, over the audio thread's own. */
const START_LEAD = 0.012;
/** Cuts come this much ahead of the beat, so its attack is whole. */
export const EARLY_SECONDS = 0.008;
/** The roll starts on the next sixteenth at the latest: any slice stays on the beat by itself. */
const ROLL_GRID_BEATS = 0.25;

/** Seconds for `beats` at `bpm`, up to `max`. */
export function beatSeconds(beats: number, bpm: number, max = Infinity): number {
  return Math.min((beats * 60) / bpm, max);
}

/** How the amount moves the echo's three levels: the track itself, the repeats, each repeat after the last. */
export function echoLevels(amount: number): { dry: number; wet: number; repeat: number } {
  const a = clamp(amount, 0, 1);
  const repeat = 0.4 + 0.42 * a;
  const dry = dryLevel(a);
  // The longer they ring, the more repeats sound at once: each a little quieter. Then they
  // take the place the track leaves.
  const wet = 1.8 * Math.sqrt(1 - repeat) * Math.sin((Math.min(1, a / 0.7) * Math.PI) / 2) * (1 + 0.4 * (1 - dry));
  return { dry, wet, repeat };
}

/** The track stays whole up to here, then makes way for its echoes or its room. */
const DRY_UNTIL = 0.6;
function dryLevel(amount: number): number {
  if (amount <= DRY_UNTIL) return 1;
  if (amount >= 1) return 0;
  return Math.cos((((amount - DRY_UNTIL) / (1 - DRY_UNTIL)) * Math.PI) / 2);
}

const REVERB_WET = 1.6;

/** The roll's high-pass: off at 0, then up to 2 kHz. */
export function rollThinHz(amount: number): number {
  return amount < 0.01 ? 0 : 25 * Math.pow(80, clamp(amount, 0, 1));
}

/**
 * Builds the effects for one channel: `source` (post-fader) in, `output` out, in place of the
 * direct connection between them. Nothing is switched on.
 */
export function createChannelFx(ctx: BaseAudioContext, source: AudioNode, output: AudioNode, bpm = 120): ChannelFx {
  const roll = createRollStage(ctx);
  const gate = createGateStage(ctx);
  const flanger = createFlangerStage(ctx);
  const phaser = createPhaserStage(ctx);
  const echo = createEchoStage(ctx);
  const reverb = createReverbStage(ctx);
  // The chop and the sweeps come first, so the echo and the room fill their gaps.
  const stages = [roll, gate, flanger, phaser, echo, reverb];
  stages.forEach((stage, i) => stage.output.connect(stages[i + 1]?.input ?? output));
  try {
    source.disconnect(output);
  } catch {
    // Not connected directly: nothing to replace.
  }
  source.connect(stages[0].input);

  const settings = defaultFx();
  const fx: ChannelFx = {
    ctx, roll, gate, flanger, phaser, echo, reverb, settings, bpm, rolling: null, echoLength: settings.echo.length, leavingAt: null, busyUntil: 0,
  };
  applyEchoTimes(fx, ctx.currentTime);
  void measureFeedbackLag().then(() => applyEchoTimes(fx, ctx.currentTime));
  setFx(fx, settings);
  return fx;
}

/**
 * Puts the channel's effects at `settings`. With the deck's `beats` the roll, the gate and the
 * sweeps land on its grid; without them they start where they are.
 */
export function setFx(fx: ChannelFx, settings: FxSettings, beats: DeckBeats | null = null): void {
  fx.settings = Object.fromEntries(FX_TYPES.map(({ type }) => [type, { ...settings[type] }])) as FxSettings;
  for (const type of RESTING_TYPES) if (settings[type].on) wake(fx[type]);
  applyGate(fx, beats);
  applyFlanger(fx, beats);
  applyPhaser(fx, beats);
  applyReverb(fx);
  // A track on its way out in an echo has the roll and the echo to itself.
  if (fx.leavingAt !== null) return;
  applyRoll(fx, beats);
  applyEcho(fx);
}

/** The deck's playing tempo (track BPM × rate): echo time and sweeps follow it. A running roll keeps its slice. */
export function setFxTempo(fx: ChannelFx, bpm: number): void {
  if (!(bpm > 0) || bpm === fx.bpm) return;
  fx.bpm = bpm;
  glideEchoTimes(fx, fx.ctx.currentTime);
  for (const type of LFO_TYPES) setLfoHz(fx.ctx, fx[type].lfo, lfoHz(fx, type));
}

const RESTING_TYPES = ['flanger', 'phaser', 'echo', 'reverb'] as const;

/**
 * Lets the effects that are off rest: they cost nothing until they are used again. For when
 * their tails are over, FX_TAIL_SECONDS after the last of them was switched off.
 */
export function restFx(fx: ChannelFx): void {
  if (fx.leavingAt !== null || fx.ctx.currentTime < fx.busyUntil) return;
  for (const type of RESTING_TYPES) if (!fx.settings[type].on) rest(fx[type]);
}

/** Longer than any tail: the long room, or an echo let go. */
export const FX_TAIL_SECONDS = 12;

const LFO_TYPES = ['gate', 'flanger', 'phaser'] as const;
type LfoType = (typeof LFO_TYPES)[number];

/** Whether anything is on whose cycle has to be kept on the deck's beats (see `alignFx`). */
export function hasRunningCycle(fx: ChannelFx): boolean {
  return LFO_TYPES.some((type) => fx.settings[type].on);
}

/** Phase errors worth restarting a cycle for: heard on the gate at once, on a sweep much later. */
const ALIGN_TOLERANCE_SECONDS: Record<LfoType, number> = { gate: 0.006, flanger: 0.08, phaser: 0.05 };

/** Puts running cycles back on the deck's beats after a seek, a loop or a jump; call it regularly. */
export function alignFx(fx: ChannelFx, beats: DeckBeats): void {
  const at = fx.ctx.currentTime + START_LEAD;
  for (const type of LFO_TYPES) {
    const { lfo } = fx[type];
    if (!fx.settings[type].on || !lfo.source || at < lfo.from) continue;
    const wanted = cyclePhase(fx, type, beats, at);
    let error = lfoPhase(lfo, at) - wanted;
    error -= Math.round(error);
    if (Math.abs(error) / lfo.hz > ALIGN_TOLERANCE_SECONDS[type]) startLfo(fx.ctx, lfo, at, wanted, lfoHz(fx, type));
  }
}

function lfoHz(fx: ChannelFx, type: LfoType): number {
  return fx.bpm / 60 / fx.settings[type].length;
}

function cyclePhase(fx: ChannelFx, type: LfoType, beats: DeckBeats, at: number): number {
  // The gate opens a hair before the beat, like every cut here.
  const phase = beats.beatAt(at + (type === 'gate' ? EARLY_SECONDS : 0)) / fx.settings[type].length;
  return phase - Math.floor(phase);
}

/** Starts, re-times or stops an effect's cycle to match its settings. */
function runCycle(fx: ChannelFx, type: LfoType, beats: DeckBeats | null): void {
  const { ctx } = fx;
  const { lfo } = fx[type];
  if (!fx.settings[type].on) {
    if (lfo.source) stopLfo(lfo, ctx.currentTime + 12 * SMOOTHING);
    return;
  }
  const hz = lfoHz(fx, type);
  if (lfo.source && Math.abs(lfo.hz / hz - 1) < 1e-6) return;
  const at = ctx.currentTime + (lfo.source ? START_LEAD : 0);
  startLfo(ctx, lfo, at, beats ? cyclePhase(fx, type, beats, at) : 0, hz);
}

function applyGate(fx: ChannelFx, beats: DeckBeats | null): void {
  const { on, amount } = fx.settings.gate;
  const depth = on ? clamp(amount, 0, 1) : 0;
  runCycle(fx, 'gate', beats);
  const at = fx.ctx.currentTime;
  glide(fx.gate.input.gain, 1 - depth, at, SMOOTHING / 4);
  glide(fx.gate.depth.gain, depth, at, SMOOTHING / 4);
}

function applyFlanger(fx: ChannelFx, beats: DeckBeats | null): void {
  const { on } = fx.settings.flanger;
  const amount = on ? clamp(fx.settings.flanger.amount, 0, 1) : 0;
  runCycle(fx, 'flanger', beats);
  const at = fx.ctx.currentTime;
  applySweep(fx.flanger, on, 1 - 0.37 * amount * amount, at);
  // All the way up: (1 + z)(1 + z²/2) at the level of the plain signal, i.e. full notches
  // between narrow peaks, what feedback does in a flanger that can have it.
  const levels = [0.63 * amount, 0.32 * amount * amount, 0.32 * amount * amount];
  for (const copies of fx.flanger.copies) copies.forEach((copy, i) => glide(copy.gain, levels[i], at, SMOOTHING));
}

function applyPhaser(fx: ChannelFx, beats: DeckBeats | null): void {
  const { on } = fx.settings.phaser;
  const amount = on ? clamp(fx.settings.phaser.amount, 0, 1) : 0;
  runCycle(fx, 'phaser', beats);
  const at = fx.ctx.currentTime;
  applySweep(fx.phaser, on, 1 - 0.3 * amount * amount, at);
  glide(fx.phaser.wet.gain, 0.7 * amount, at, SMOOTHING);
}

/** `keep`: how much of the untreated signal stays in above the bass (the bass always does). */
function applySweep(stage: FlangerStage | PhaserStage, on: boolean, keep: number, at: number): void {
  glide(stage.keep.dry.gain, keep, at, SMOOTHING);
  glide(stage.keep.bass.gain, 1 - keep, at, SMOOTHING);
  glide(stage.send.gain, on ? 1 : 0, at, SMOOTHING);
}

function applyReverb(fx: ChannelFx): void {
  const { on, amount, length } = fx.settings.reverb;
  const at = fx.ctx.currentTime;
  glide(fx.reverb.dry.gain, on ? dryLevel(amount) : 1, at, SMOOTHING);
  if (on) {
    glide(fx.reverb.wet.gain, REVERB_WET * Math.sin((Math.min(1, amount / 0.8) * Math.PI) / 2), at, SMOOTHING);
    fx.reverb.room(length);
  }
  for (const [seconds, send] of fx.reverb.rooms) glide(send.gain, on && seconds === length ? 1 : 0, at, SMOOTHING);
}

// --- Echo -------------------------------------------------------------------

/** Loop level once an echo is let go: the tail is gone in a few seconds however high it was. */
const RELEASED_REPEAT = 0.6;

function echoTimes(fx: ChannelFx, length: number): { left: number; right: number; back: number } {
  const seconds = beatSeconds(length, fx.bpm, MAX_ECHO_SECONDS);
  return { left: seconds, right: 2 * seconds, back: 2 * seconds - feedbackLagSeconds(fx.ctx) };
}

function applyEchoTimes(fx: ChannelFx, at: number): void {
  const { left, right, back } = echoTimes(fx, fx.echoLength);
  for (const [param, value] of [[fx.echo.tapLeft.delayTime, left], [fx.echo.tapRight.delayTime, right], [fx.echo.back.delayTime, back]] as const) {
    param.cancelScheduledValues(at);
    param.setValueAtTime(value, at);
  }
}

function glideEchoTimes(fx: ChannelFx, at: number): void {
  const { left, right, back } = echoTimes(fx, fx.echoLength);
  glide(fx.echo.tapLeft.delayTime, left, at, DELAY_SMOOTHING);
  glide(fx.echo.tapRight.delayTime, right, at, DELAY_SMOOTHING);
  glide(fx.echo.back.delayTime, back, at, DELAY_SMOOTHING);
}

/** The echo's levels as its settings have them; its tail keeps its level when it is switched off. */
function echoTargets(fx: ChannelFx): { dry: number; send: number; wet: number; second: number; feedback: number } {
  const { on, amount } = fx.settings.echo;
  const levels = echoLevels(amount);
  const repeat = on ? levels.repeat : Math.min(levels.repeat, RELEASED_REPEAT);
  return { dry: on ? levels.dry : 1, send: on ? 1 : 0, wet: levels.wet, second: repeat, feedback: repeat * repeat };
}

function applyEcho(fx: ChannelFx): void {
  const { echo } = fx;
  const at = fx.ctx.currentTime;
  const target = echoTargets(fx);
  glide(echo.dry.gain, target.dry, at, SMOOTHING);
  glide(echo.send.gain, target.send, at, SMOOTHING / 4);
  glide(echo.second.gain, target.second, at, SMOOTHING);
  const { length } = fx.settings.echo;
  if (length === fx.echoLength) {
    // The times too: an automix echo-out taken back had moved them.
    glideEchoTimes(fx, at);
    glide(echo.wet.gain, target.wet, at, SMOOTHING);
    glide(echo.feedback.gain, target.feedback, at, SMOOTHING);
    return;
  }
  // A new echo time: a dip of a few milliseconds hides the step (a glide would yelp).
  fx.echoLength = length;
  const step = at + 1.25 * CUT_SECONDS;
  applyEchoTimes(fx, step);
  for (const [param, value] of [[echo.wet.gain, target.wet], [echo.feedback.gain, target.feedback]] as const) {
    cut(param, 0, at);
    cut(param, value, step, 0);
  }
}

// --- Roll -------------------------------------------------------------------

function applyRoll(fx: ChannelFx, beats: DeckBeats | null): void {
  const { on, amount, length } = fx.settings.roll;
  const { ctx, roll } = fx;
  settleHighpass(roll.thin.frequency, on ? rollThinHz(amount) : 0, ctx, SMOOTHING);
  if (!on) {
    if (fx.rolling) endRoll(fx, ctx.currentTime);
    return;
  }
  if (!fx.rolling) return startRoll(fx, length, nextCut(fx, beats, Math.min(length, ROLL_GRID_BEATS), 0));
  if (fx.rolling.length === length) return;

  if (length < fx.rolling.length) {
    // Shorter: the end of the slice, from a line where the grid has one.
    const at = nextCut(fx, beats, Math.min(length, ROLL_GRID_BEATS), 0);
    const seconds = sliceSeconds(fx, length);
    for (const param of [roll.wet.gain, roll.feedback.gain]) {
      cut(param, 0, at - 1.25 * CUT_SECONDS, 1);
      cut(param, 1, at, 0);
    }
    setSlice(fx, seconds, at);
    fx.rolling = { from: at, seconds, length };
  } else {
    // Longer: the line only holds the short slice, so the track comes back for as long as it
    // takes to record a new one.
    const now = ctx.currentTime;
    endRoll(fx, now);
    startRoll(fx, length, nextCut(fx, beats, Math.min(length, ROLL_GRID_BEATS), beatSeconds(length, fx.bpm, MAX_ROLL_SECONDS) + 0.02));
  }
}

/** The next cut on the deck's grid of `unit` beats, at least `wait` seconds from now. */
function nextCut(fx: ChannelFx, beats: DeckBeats | null, unit: number, wait: number): number {
  const earliest = fx.ctx.currentTime + START_LEAD + wait;
  if (!beats) return earliest;
  const beat = Math.ceil(beats.beatAt(earliest + EARLY_SECONDS) / unit - 1e-6) * unit;
  return Math.max(earliest, beats.timeOf(beat) - EARLY_SECONDS);
}

/** A slice in whole samples: a fraction would be interpolated, and dull a little more every pass. */
function sliceSeconds(fx: ChannelFx, length: number): number {
  const { sampleRate } = fx.ctx;
  return Math.round(beatSeconds(length, fx.bpm, MAX_ROLL_SECONDS) * sampleRate) / sampleRate;
}

function setSlice(fx: ChannelFx, seconds: number, at: number): void {
  for (const [param, value] of [[fx.roll.tap.delayTime, seconds], [fx.roll.back.delayTime, seconds - feedbackLagSeconds(fx.ctx)]] as const) {
    param.cancelScheduledValues(at);
    param.setValueAtTime(value, at);
  }
}

/** From `at` the line repeats what it heard in the slice before it. */
function startRoll(fx: ChannelFx, length: number, at: number): void {
  const { roll } = fx;
  const seconds = sliceSeconds(fx, length);
  setSlice(fx, seconds, Math.max(fx.ctx.currentTime, at - START_LEAD / 2));
  cut(roll.dry.gain, 0, at, 1);
  cut(roll.wet.gain, 1, at, 0);
  cut(roll.feed.gain, 0, at, 1);
  cut(roll.feedback.gain, 1, at, 0);
  fx.rolling = { from: at, seconds, length };
}

/** The track, which has been running underneath, comes back where it would have been. */
function endRoll(fx: ChannelFx, at: number): void {
  const { roll } = fx;
  cut(roll.dry.gain, 1, at);
  cut(roll.wet.gain, 0, at);
  cut(roll.feed.gain, 1, at);
  cut(roll.feedback.gain, 0, at);
  fx.rolling = null;
}

// --- Leaving in an echo -----------------------------------------------------

const LEAVE_BEATS = 1;
const LEAVE_REPEAT = 0.68;
const LEAVE_WET = 1.1;

/**
 * Takes the track out at clock time `at`: its last beat (or the roll's slice) plays once more
 * in its place and echoes away, at the echo's own length. The deck may stop any time after
 * `at`; the channel stays silent until `endLeave`. Returns when that last beat is over.
 */
export function scheduleLeave(fx: ChannelFx, at: number): number {
  const { ctx, roll, echo } = fx;
  const last = fx.rolling ? fx.rolling.seconds : beatSeconds(LEAVE_BEATS, fx.bpm, MAX_ROLL_SECONDS);
  const [track, slice] = fx.rolling ? [0, 1] : [1, 0];
  if (!fx.rolling) setSlice(fx, last, ctx.currentTime);
  wake(echo);
  fx.leavingAt = at;
  fx.rolling = null;
  cut(roll.dry.gain, 0, at, track);
  cut(roll.wet.gain, 1, at, slice);
  cut(roll.wet.gain, 0, at + last, 1);
  cut(roll.feed.gain, 0, at, track);
  cut(roll.feedback.gain, 0, at, slice);
  cut(echo.dry.gain, 1, at);
  cut(echo.send.gain, 1, at);
  cut(echo.wet.gain, LEAVE_WET, at);
  cut(echo.second.gain, LEAVE_REPEAT, at);
  cut(echo.feedback.gain, LEAVE_REPEAT * LEAVE_REPEAT, at);
  return at + last + CUT_SECONDS;
}

/** Gives the channel back: once the deck has stopped and its last beat is over, or to take the move back. */
export function endLeave(fx: ChannelFx): void {
  if (fx.leavingAt === null) return;
  const { roll, echo } = fx;
  const at = fx.ctx.currentTime;
  fx.leavingAt = null;
  const target = echoTargets(fx);
  const back: [AudioParam, number][] = [
    [roll.dry.gain, 1],
    [roll.wet.gain, 0],
    [roll.feed.gain, 1],
    [roll.feedback.gain, 0],
    [echo.dry.gain, target.dry],
    [echo.send.gain, target.send],
  ];
  // Its tail rings out as it was, unless the echo is on.
  if (fx.settings.echo.on) back.push([echo.wet.gain, target.wet], [echo.second.gain, target.second], [echo.feedback.gain, target.feedback]);
  for (const [param, value] of back) cut(param, value, at);
}

/** Automix's echo-out: the repeats are a beat apart, each half as loud as the one before. */
const ECHO_OUT_REPEAT = 0.5;
const ECHO_OUT_WET = 1.1;
/** Beats after which the tail is inaudible and the effect is put back. */
const ECHO_OUT_BEATS = 8;

/**
 * The echo-out of a planned cut at clock time `at`: the beat before it goes into the echo,
 * whose repeats ring on once the channel's fader is down. Everything is scheduled, the way back
 * to the channel's own setting included; the parameters are returned so a caller can take the
 * move back (`setFx` with the channel's settings). Leaves an echo the user has on alone.
 */
export function scheduleEchoOut(fx: ChannelFx, at: number, bpm: number): AudioParam[] {
  if (fx.settings.echo.on || fx.leavingAt !== null || !(bpm > 0)) return [];
  const { ctx, echo } = fx;
  wake(echo);
  const beat = 60 / bpm;
  const from = Math.max(ctx.currentTime, at - beat);
  const end = at + ECHO_OUT_BEATS * beat;
  fx.busyUntil = end;
  const own = { ...echoTimes(fx, fx.echoLength), ...echoTargets(fx) };
  const out = beatSeconds(1, bpm, MAX_ECHO_SECONDS);
  const steps: [AudioParam, [number, number][]][] = [
    [echo.tapLeft.delayTime, [[from, out], [end, own.left]]],
    [echo.tapRight.delayTime, [[from, 2 * out], [end, own.right]]],
    [echo.back.delayTime, [[from, 2 * out - feedbackLagSeconds(ctx)], [end, own.back]]],
    [echo.second.gain, [[from, ECHO_OUT_REPEAT], [end, own.second]]],
    [echo.feedback.gain, [[from, ECHO_OUT_REPEAT * ECHO_OUT_REPEAT], [end, own.feedback]]],
    [echo.send.gain, [[from, 1], [at, 0]]],
    [echo.wet.gain, [[from, ECHO_OUT_WET], [end, own.wet]]],
  ];
  for (const [param, moves] of steps) {
    param.cancelScheduledValues(ctx.currentTime);
    let held = param.value;
    for (const [time, value] of moves) {
      param.setValueAtTime(held, time);
      param.linearRampToValueAtTime(value, time + SMOOTHING);
      held = value;
    }
  }
  return steps.map(([param]) => param);
}

/** Moves a parameter to `value` from wherever it is at `at` (now), dropping what was scheduled after. */
function glide(param: AudioParam, value: number, at: number, timeConstant: number): void {
  param.cancelAndHoldAtTime(at);
  param.setTargetAtTime(value, at, timeConstant);
}

/**
 * Takes a parameter to `value` in CUT_SECONDS from clock time `at`. A cut scheduled ahead says
 * what the parameter stands at by then: `from` (its value now, by default).
 */
function cut(param: AudioParam, value: number, at: number, from = param.value): void {
  param.cancelScheduledValues(at);
  param.setValueAtTime(from, at);
  param.linearRampToValueAtTime(value, at + CUT_SECONDS);
}
