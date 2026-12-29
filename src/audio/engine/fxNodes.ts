/**
 * The nodes the channel effects are built from (see `fx.ts` for what drives them). Every effect
 * is a stage with an input and an output; switched off, a stage passes the signal untouched.
 */

/** Web Audio reads low/high-pass Q in dB: Butterworth, and critically damped (no overshoot). */
const BUTTERWORTH_Q_DB = 20 * Math.log10(Math.SQRT1_2);
const DAMPED_Q_DB = 20 * Math.log10(0.5);

/** Longest slice the roll repeats, and longest echo time. */
export const MAX_ROLL_SECONDS = 4;
export const MAX_ECHO_SECONDS = 2;

/**
 * Chromium feeds a loop of nodes the previous 128-sample block, so a feedback delay repeats
 * that much later than asked: an eighth repeat trails the beat by 20 ms, a roll drifts off the
 * grid. The feedback path is shortened by the lag, which the live graph measures once; other
 * engines (the offline renders) have none.
 */
let feedbackLagFrames = typeof OfflineAudioContext === 'undefined' ? 0 : 128;
let lagMeasured: Promise<number> | null = null;

export function feedbackLagSeconds(ctx: BaseAudioContext): number {
  return feedbackLagFrames / ctx.sampleRate;
}

/** Measures the lag above on this browser: how late the second repeat of a click comes. */
export function measureFeedbackLag(): Promise<number> {
  lagMeasured ??= (async () => {
    if (typeof OfflineAudioContext === 'undefined') return feedbackLagFrames;
    const delayFrames = 1024;
    const ctx = new OfflineAudioContext(1, 4096, 48000);
    const click = ctx.createBuffer(1, 1, ctx.sampleRate);
    click.getChannelData(0)[0] = 1;
    const source = ctx.createBufferSource();
    source.buffer = click;
    const delay = ctx.createDelay(1);
    delay.delayTime.value = delayFrames / ctx.sampleRate;
    const feedback = ctx.createGain();
    source.connect(delay);
    delay.connect(feedback);
    feedback.connect(delay);
    delay.connect(ctx.destination);
    source.start();
    const out = (await ctx.startRendering()).getChannelData(0);
    const second = out.findIndex((v, i) => i > delayFrames + 64 && Math.abs(v) > 0.5);
    if (second > 0) feedbackLagFrames = second - 2 * delayFrames;
    return feedbackLagFrames;
  })();
  return lagMeasured;
}

/**
 * A stage whose treatment costs something even while it is silent. At rest its own outputs are
 * unplugged and the browser stops running what is behind them; the untouched signal isn't
 * affected.
 */
export interface RestingStage {
  output: GainNode;
  /** What the treatment adds to the output. */
  adds: GainNode[];
  awake: boolean;
}

export function wake(stage: RestingStage): void {
  if (stage.awake) return;
  stage.adds.forEach((node) => node.connect(stage.output));
  stage.awake = true;
}

/** Only for a stage that is off and whose tail is over. */
export function rest(stage: RestingStage): void {
  if (!stage.awake) return;
  stage.adds.forEach((node) => node.disconnect(stage.output));
  stage.awake = false;
}

export function gain(ctx: BaseAudioContext, value: number): GainNode {
  const node = ctx.createGain();
  node.gain.value = value;
  return node;
}

function filter(ctx: BaseAudioContext, type: 'lowpass' | 'highpass', hz: number, q = BUTTERWORTH_Q_DB): BiquadFilterNode {
  const node = ctx.createBiquadFilter();
  node.type = type;
  node.frequency.value = hz;
  node.Q.value = q;
  return node;
}

/** A steep high-pass (24 dB per octave): what goes into the echo and the room has no bass left. */
function noBass(ctx: BaseAudioContext, hz: number): [BiquadFilterNode, BiquadFilterNode] {
  return [filter(ctx, 'highpass', hz, 20 * Math.log10(0.5412)), filter(ctx, 'highpass', hz, 20 * Math.log10(1.3066))];
}

function chain(...nodes: AudioNode[]): void {
  for (let i = 0; i + 1 < nodes.length; i++) nodes[i].connect(nodes[i + 1]);
}

/** A wave shaper from a function on [-1, 1]; an odd point count keeps 0 exactly at 0. */
function shaper(ctx: BaseAudioContext, law: (x: number) => number, points = 2049): WaveShaperNode {
  const node = ctx.createWaveShaper();
  node.curve = Float32Array.from({ length: points }, (_, i) => law((2 * i) / (points - 1) - 1));
  return node;
}

/** How far the dry signal pushes the echoes and the reverb down while it plays, and how fast. */
const DUCK_DEPTH = 0.55;
/** Average level (post-trim music sits around 0.1–0.2) at which the full depth is reached. */
const DUCK_FULL_LEVEL = 0.14;
const DUCK_HZ = 5;

/** A gain that dips while `key` is loud: tails stay out of the way, then bloom when it stops. */
function createDuck(ctx: BaseAudioContext, key: AudioNode): GainNode {
  const duck = gain(ctx, 1);
  const follow = filter(ctx, 'lowpass', DUCK_HZ, DAMPED_Q_DB);
  const law = shaper(ctx, (level) => {
    const x = Math.min(1, Math.max(0, level) / DUCK_FULL_LEVEL);
    return -DUCK_DEPTH * x * x * (3 - 2 * x);
  });
  chain(key, shaper(ctx, Math.abs), follow, law);
  law.connect(duck.gain);
  return duck;
}

/**
 * Holds the average level of `input` under `ceiling`: repeats that fall on the beat are copies
 * of each other and would add up to several times the track.
 */
function createLeveller(ctx: BaseAudioContext, input: AudioNode, ceiling: number): GainNode {
  const level = gain(ctx, 1);
  const law = shaper(ctx, (x) => (x > ceiling ? ceiling / x - 1 : 0));
  chain(input, level);
  chain(input, shaper(ctx, Math.abs), filter(ctx, 'lowpass', DUCK_HZ, DAMPED_Q_DB), law);
  law.connect(level.gain);
  return level;
}

// --- Roll -------------------------------------------------------------------

/**
 * The last slice of the track, repeated. A delay line always records the input; to roll, the
 * recording stops and the line feeds itself at unity, so it plays its last `tap` seconds round
 * and round while the track runs on silently underneath.
 */
export interface RollStage {
  input: GainNode;
  output: GainNode;
  dry: GainNode;
  wet: GainNode;
  /** The track into the line, and the line into itself. */
  feed: GainNode;
  feedback: GainNode;
  tap: DelayNode;
  back: DelayNode;
  /** High-pass on the slice (0 Hz: off). */
  thin: BiquadFilterNode;
}

export function createRollStage(ctx: BaseAudioContext): RollStage {
  const input = gain(ctx, 1);
  const output = gain(ctx, 1);
  const dry = gain(ctx, 1);
  const wet = gain(ctx, 0);
  const feed = gain(ctx, 1);
  const feedback = gain(ctx, 0);
  const line = gain(ctx, 1);
  const tap = ctx.createDelay(MAX_ROLL_SECONDS + 0.1);
  const back = ctx.createDelay(MAX_ROLL_SECONDS + 0.1);
  const thin = filter(ctx, 'highpass', 0, 1);
  chain(input, dry, output);
  chain(input, feed, line, tap, thin, wet, output);
  chain(line, back, feedback, line);
  return { input, output, dry, wet, feed, feedback, tap, back, thin };
}

// --- Gate -------------------------------------------------------------------

/** The track chopped in time: open for the first half of each cycle. */
export interface GateStage {
  input: GainNode;
  output: GainNode;
  /** How far it closes: the gate's own gain rests at 1 − depth and the cycle adds up to depth. */
  depth: GainNode;
  lfo: Lfo;
}

export function createGateStage(ctx: BaseAudioContext): GateStage {
  const vca = gain(ctx, 1);
  const depth = gain(ctx, 0);
  const lfo = createLfo(ctx, gateCycle(ctx));
  lfo.out.connect(depth);
  depth.connect(vca.gain);
  return { input: vca, output: vca, depth, lfo };
}

// --- Flanger and phaser -----------------------------------------------------

/** The sweeps work above this; the bass passes straight through, in mono and in phase. */
const SWEEP_CROSSOVER_HZ = 110;

/**
 * A stage that treats only the signal above the bass: `keep` is how much of the untreated
 * upper part stays in, `wet` how much of the treated one is added.
 */
interface SweepStage extends RestingStage {
  input: GainNode;
  keep: { dry: GainNode; bass: GainNode };
  /** Feeds the treatment; 0 while off. */
  send: GainNode;
  wet: GainNode;
  lfo: Lfo;
}

function createSweepStage(ctx: BaseAudioContext, cycle: AudioBuffer): SweepStage & { left: GainNode; right: GainNode; merge: ChannelMergerNode; lfoSplit: ChannelSplitterNode } {
  const input = gain(ctx, 1);
  const output = gain(ctx, 1);
  // Dry at `keep`, with what that takes from the bass put back.
  const dry = gain(ctx, 1);
  const bass = gain(ctx, 0);
  const low = filter(ctx, 'lowpass', SWEEP_CROSSOVER_HZ);
  chain(input, dry, output);
  chain(input, low, bass);
  // The upper part: the input less its bass, always as two channels (each has its own sweep).
  const send = gain(ctx, 0);
  send.channelCount = 2;
  send.channelCountMode = 'explicit';
  const invert = gain(ctx, -1);
  input.connect(send);
  chain(low, invert, send);
  const split = ctx.createChannelSplitter(2);
  chain(send, filter(ctx, 'highpass', SWEEP_CROSSOVER_HZ), split);
  const [left, right] = [gain(ctx, 1), gain(ctx, 1)];
  split.connect(left, 0);
  split.connect(right, 1);
  const merge = ctx.createChannelMerger(2);
  const wet = gain(ctx, 1);
  chain(merge, wet);
  const lfo = createLfo(ctx, cycle);
  const lfoSplit = ctx.createChannelSplitter(2);
  lfo.out.connect(lfoSplit);
  return { input, output, adds: [bass, wet], awake: false, keep: { dry, bass }, send, wet, lfo, left, right, merge, lfoSplit };
}

export interface FlangerStage extends SweepStage {
  /** Levels of the copies at one, two and three times the swept delay: the later ones sharpen it. */
  copies: [GainNode, GainNode, GainNode][];
}

/** The swept delay, from a bright, open comb to a deep one. */
const FLANGER_MIN_SECONDS = 0.0003;
const FLANGER_MAX_SECONDS = 0.0055;

/**
 * Copies of the signal a few milliseconds late, their delay swept. Echoes of echoes, which make
 * a flanger sing, are copies at multiples of the delay: a feedback loop can't be this short.
 */
export function createFlangerStage(ctx: BaseAudioContext): FlangerStage {
  const stage = createSweepStage(ctx, flangerCycle(ctx));
  const copies = [stage.left, stage.right].map((side, channel) => {
    return [1, 2, 3].map((multiple) => {
      const delay = ctx.createDelay(0.03);
      delay.delayTime.value = 0;
      const sweep = gain(ctx, multiple);
      stage.lfoSplit.connect(sweep, channel);
      sweep.connect(delay.delayTime);
      const level = gain(ctx, 0);
      chain(side, delay, level);
      level.connect(stage.merge, 0, channel);
      return level;
    }) as [GainNode, GainNode, GainNode];
  });
  return { ...stage, copies };
}

export type PhaserStage = SweepStage;

const PHASER_STAGES = 6;
const PHASER_CENTRE_HZ = 850;
/** Sweep either side of the centre, in cents (1200 = an octave): even to the ear. */
const PHASER_SWEEP_CENTS = 2000;

/** Three notches swept through the mids, a quarter cycle apart left and right. */
export function createPhaserStage(ctx: BaseAudioContext): PhaserStage {
  const stage = createSweepStage(ctx, sineCycle(ctx));
  [stage.left, stage.right].forEach((side, channel) => {
    const sweep = gain(ctx, PHASER_SWEEP_CENTS);
    stage.lfoSplit.connect(sweep, channel);
    let last: AudioNode = side;
    for (let i = 0; i < PHASER_STAGES; i++) {
      const allpass = ctx.createBiquadFilter();
      allpass.type = 'allpass';
      allpass.frequency.value = PHASER_CENTRE_HZ;
      allpass.Q.value = 0.55;
      sweep.connect(allpass.detune);
      last.connect(allpass);
      last = allpass;
    }
    last.connect(stage.merge, 0, channel);
  });
  return stage;
}

// --- Echo -------------------------------------------------------------------

/** The echoes start above the kick and the bassline, so two tracks' basses never pile up. */
const ECHO_LOW_CUT_HZ = 200;
/** Every pass loses some top, like tape. */
const ECHO_DAMP_HZ = 5200;
/** Average level the repeats together stay under (the track itself sits around 0.1–0.2). */
const ECHO_CEILING = 0.08;
/** How far the repeats go left and right (1 = hard). */
const ECHO_WIDTH = 0.6;

/**
 * Repeats that alternate left and right. One loop of twice the echo time feeds both sides: the
 * left takes it after one echo time, the right after two.
 */
export interface EchoStage extends RestingStage {
  input: GainNode;
  dry: GainNode;
  send: GainNode;
  wet: GainNode;
  tapLeft: DelayNode;
  tapRight: DelayNode;
  back: DelayNode;
  /** Level of the second repeat, and of the loop (two repeats on). */
  second: GainNode;
  feedback: GainNode;
}

export function createEchoStage(ctx: BaseAudioContext): EchoStage {
  const input = gain(ctx, 1);
  const output = gain(ctx, 1);
  const dry = gain(ctx, 1);
  chain(input, dry, output);

  const send = gain(ctx, 0);
  const line = gain(ctx, 1);
  chain(input, send, ...noBass(ctx, ECHO_LOW_CUT_HZ), line);
  const back = ctx.createDelay(2 * MAX_ECHO_SECONDS + 0.1);
  const feedback = gain(ctx, 0);
  // Soft saturation: loud repeats thicken instead of piling up.
  chain(line, back, filter(ctx, 'lowpass', ECHO_DAMP_HZ), shaper(ctx, (x) => Math.tanh(1.4 * x) / 1.4), feedback, line);

  const tapLeft = ctx.createDelay(MAX_ECHO_SECONDS + 0.1);
  const tapRight = ctx.createDelay(2 * MAX_ECHO_SECONDS + 0.1);
  const second = gain(ctx, 0);
  const duck = createDuck(ctx, dry);
  const pan = (value: number) => {
    const node = ctx.createStereoPanner();
    node.pan.value = value;
    return node;
  };
  const repeats = gain(ctx, 1);
  chain(line, tapLeft, pan(-ECHO_WIDTH), repeats);
  chain(line, tapRight, second, pan(ECHO_WIDTH), repeats);
  createLeveller(ctx, repeats, ECHO_CEILING).connect(duck);
  const wet = gain(ctx, 0);
  duck.connect(wet);
  return { input, output, adds: [wet], awake: false, dry, send, wet, tapLeft, tapRight, back, second, feedback };
}

// --- Reverb -----------------------------------------------------------------

const REVERB_LOW_CUT_HZ = 230;
/** Average level the room stays under, like the echo's repeats. */
const ROOM_CEILING = 0.07;

/** A room per tail length, each built the first time it is used; switching lets the old one ring out. */
export interface ReverbStage extends RestingStage {
  input: GainNode;
  dry: GainNode;
  wet: GainNode;
  /** The room's own send; 0 unless the effect is on and this is the chosen length. */
  room: (seconds: number) => GainNode;
  rooms: Map<number, GainNode>;
}

export function createReverbStage(ctx: BaseAudioContext): ReverbStage {
  const input = gain(ctx, 1);
  const output = gain(ctx, 1);
  const dry = gain(ctx, 1);
  chain(input, dry, output);
  const wet = gain(ctx, 0);
  const duck = createDuck(ctx, dry);
  const tails = gain(ctx, 1);
  createLeveller(ctx, tails, ROOM_CEILING).connect(duck);
  duck.connect(wet);
  const rooms = new Map<number, GainNode>();
  const room = (seconds: number) => {
    let send = rooms.get(seconds);
    if (!send) {
      send = gain(ctx, 0);
      const convolver = ctx.createConvolver();
      convolver.buffer = roomImpulse(ctx, seconds);
      chain(input, send, ...noBass(ctx, REVERB_LOW_CUT_HZ), convolver, tails);
      rooms.set(seconds, send);
    }
    return send;
  };
  return { input, output, adds: [wet], awake: false, dry, wet, room, rooms };
}

const impulses = new WeakMap<BaseAudioContext, Map<number, AudioBuffer>>();

/**
 * A synthetic room whose tail falls 60 dB in `seconds`: a short gap, a few early reflections,
 * then dense noise that darkens as it fades (highs die faster in any real room). Left and right
 * are independent, seeded so renders repeat.
 */
function roomImpulse(ctx: BaseAudioContext, seconds: number): AudioBuffer {
  let cache = impulses.get(ctx);
  if (!cache) impulses.set(ctx, (cache = new Map()));
  const cached = cache.get(seconds);
  if (cached) return cached;

  const rate = ctx.sampleRate;
  const gapFrames = Math.round((0.008 + 0.004 * Math.min(4, seconds)) * rate);
  const frames = Math.round(seconds * 1.05 * rate);
  const buffer = ctx.createBuffer(2, gapFrames + frames, rate);
  const fall = (rt: number) => Math.pow(10, -3 / (rt * rate));
  const [lowFall, highFall] = [fall(seconds), fall(seconds * 0.42)];
  const split = 1 - Math.exp((-2 * Math.PI * 1400) / rate);
  const soften = 1 - Math.exp((-2 * Math.PI * 9000) / rate);
  const onset = 1 / ((0.006 + 0.008 * Math.min(3, seconds)) * rate);
  for (let channel = 0; channel < 2; channel++) {
    const data = buffer.getChannelData(channel);
    let seed = 0x2f6e2b1 + channel * 0x9e3779b;
    const random = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0xffffffff;
    };
    let [low, smooth, lowLevel, highLevel] = [0, 0, 1, 0.8];
    for (let i = 0; i < frames; i++) {
      const noise = 2 * random() - 1;
      low += split * (noise - low);
      smooth += soften * (2.2 * low * lowLevel + (noise - low) * highLevel - smooth);
      data[gapFrames + i] = smooth * (1 - Math.exp(-i * onset));
      lowLevel *= lowFall;
      highLevel *= highFall;
    }
    for (let n = 0; n < 8; n++) {
      const at = Math.round((0.004 + 0.055 * Math.min(1, seconds / 2) * ((n + random()) / 8)) * rate);
      data[gapFrames + at] += (random() < 0.5 ? -1 : 1) * 2.2 * (1 - n / 10);
    }
  }
  cache.set(seconds, buffer);
  return buffer;
}

// --- Cycles locked to the beat ----------------------------------------------

/**
 * One cycle of a control signal, looped. A buffer rather than an oscillator: it can take any
 * shape and start at any point of the cycle, so the sweeps and the gate sit on the track's beats.
 */
export interface Lfo {
  out: GainNode;
  cycle: AudioBuffer;
  source: AudioBufferSourceNode | null;
  /** Clock time and phase (cycles) it was last set at, and its speed. */
  from: number;
  phase: number;
  hz: number;
}

function createLfo(ctx: BaseAudioContext, cycle: AudioBuffer): Lfo {
  return { out: gain(ctx, 1), cycle, source: null, from: 0, phase: 0, hz: 1 };
}

export function lfoPhase(lfo: Lfo, time: number): number {
  const phase = lfo.phase + (time - lfo.from) * lfo.hz;
  return phase - Math.floor(phase);
}

const speedOf = (lfo: Lfo, ctx: BaseAudioContext) => (lfo.hz * lfo.cycle.length) / ctx.sampleRate;

/** (Re)starts the cycle at clock time `at`, `phase` of the way through. */
export function startLfo(ctx: BaseAudioContext, lfo: Lfo, at: number, phase: number, hz: number): void {
  stopLfo(lfo, at);
  Object.assign(lfo, { from: at, phase, hz });
  const source = ctx.createBufferSource();
  source.buffer = lfo.cycle;
  source.loop = true;
  source.playbackRate.value = speedOf(lfo, ctx);
  source.connect(lfo.out);
  source.start(at, phase * lfo.cycle.duration);
  lfo.source = source;
}

export function setLfoHz(ctx: BaseAudioContext, lfo: Lfo, hz: number): void {
  if (!lfo.source || lfo.hz === hz) return;
  const now = Math.max(ctx.currentTime, lfo.from);
  Object.assign(lfo, { phase: lfoPhase(lfo, now), from: now, hz });
  lfo.source.playbackRate.setValueAtTime(speedOf(lfo, ctx), now);
}

export function stopLfo(lfo: Lfo, at: number): void {
  lfo.source?.stop(at);
  lfo.source = null;
}

const CYCLE_FRAMES = 4096;

function cycle(ctx: BaseAudioContext, channels: ((phase: number) => number)[]): AudioBuffer {
  const buffer = ctx.createBuffer(channels.length, CYCLE_FRAMES, ctx.sampleRate);
  channels.forEach((law, channel) => {
    const data = buffer.getChannelData(channel);
    for (let i = 0; i < CYCLE_FRAMES; i++) data[i] = law(i / CYCLE_FRAMES);
  });
  return buffer;
}

/** Share of the gate's cycle its edges take: quick, without a click. */
const GATE_EDGE = 0.025;

function gateCycle(ctx: BaseAudioContext): AudioBuffer {
  const rise = (x: number) => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, x)));
  return cycle(ctx, [(phase) => (phase < 0.5 ? rise(phase / GATE_EDGE) : rise((0.5 + GATE_EDGE - phase) / GATE_EDGE))]);
}

const sineCycle = (ctx: BaseAudioContext) =>
  cycle(ctx, [0, 0.25].map((shift) => (phase: number) => -Math.cos(2 * Math.PI * (phase + shift))));

/** The flanger's delay over a cycle (right a little ahead of left), even to the ear. */
const flangerCycle = (ctx: BaseAudioContext) =>
  cycle(
    ctx,
    [0, 0.06].map((shift) => (phase: number) => {
      const open = 0.5 + 0.5 * Math.cos(2 * Math.PI * (phase + shift));
      return FLANGER_MAX_SECONDS * Math.pow(FLANGER_MIN_SECONDS / FLANGER_MAX_SECONDS, open);
    }),
  );
