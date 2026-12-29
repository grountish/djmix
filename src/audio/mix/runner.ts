import type { BeatClock } from '../analysis/beatClock';
import { FILTER_HIGHPASS_MIN_HZ, filterKnobToCutoffs, settleHighpass } from '../engine/curves';
import type { DeckPlayer } from '../engine/deckPlayer';
import { scheduleEchoOut, setFx } from '../engine/fx';
import { type DeckId, type EqBand, getChannelFx, type MixGraph, setCrossfaderPosition, setParamSmooth } from '../engine/mixGraph';
import { STRETCH_LEAD } from '../engine/stretch';
import { loopedTrackBar } from './mixPoints';
import type { PartLane, SplitPlan } from './splitPlan';
import { eqDbToGain, interpolate, type Lane, type LaneControl, type LaneTarget, laneValueAt } from './templates';

export interface RunnerDeck {
  id: DeckId;
  player: DeckPlayer;
  clock: BeatClock;
}

interface Command {
  at: number;
  /**
   * 'started' / 'stop' fire once the clock passes `at`; 'rate' and 'jump' (back to the loop
   * start, with the rate from then on) go out ahead of it.
   */
  kind: 'rate' | 'jump' | 'stop' | 'started';
  rate?: number;
  trackTime?: number;
}

/** Where every automated control stands, per deck, in the lanes' own units. */
export type LaneValues = Record<LaneTarget, Partial<Record<LaneControl, number>>>;

/** Rate changes go out this far ahead: past the stretcher's lead, one pending per deck. */
const SEND_AHEAD = STRETCH_LEAD + 0.15;
const CURVE_POINTS = 48;
const RATE_EPSILON = 1e-7;
/** Time constant for putting a stopped deck's controls back to neutral. */
const PARAM_RESET_SMOOTHING = 0.01;
/** The outgoing deck's controls are eased to where the blend starts from over this long… */
const OPENING_SECONDS = 0.5;
/** …clear of the first automated move by this much (a curve can't start inside a ramp). */
const OPENING_MARGIN = 0.02;
const OPENING_TOLERANCE = 0.01;
/**
 * Beat-lock rates further than this from the planned incoming rate mean a beat clock is wrong
 * (beats miscounted); the incoming deck then holds the planned rate instead of chasing them.
 */
const MAX_LOCK_DEVIATION = 0.03;

/**
 * Plays a TransitionPlan on the audio clock. Everything is derived from the outgoing track's
 * beat timeline, so the incoming deck is locked beat for beat: each beat it gets the rate
 * that brings its next beat onto the outgoing deck's next beat. Call `start()` once, then
 * `dispatch(now)` regularly (at `nextWakeTime()`) until `finished`.
 */
export class TransitionRunner {
  /** Clock time the incoming track enters (overlap start). */
  incomingStart = 0;
  /** Clock time the outgoing track is gone (overlap end). */
  overlapEnd = 0;
  /** Clock time the incoming track is at the tempo it stays at (its own, or the held one). */
  finishTime = 0;
  finished = false;
  /** The beat clocks disagreed beyond MAX_LOCK_DEVIATION, so the incoming deck wasn't beat-locked. */
  lockAbandoned = false;

  private readonly queues: Record<LaneTarget, Command[]> = { outgoing: [], incoming: [] };
  private readonly pendingUntil: Record<LaneTarget, number> = { outgoing: -Infinity, incoming: -Infinity };
  private readonly outgoingBeats = new Map<number, number>();
  /** Rate the outgoing deck plays each of those beats at. */
  private readonly outgoingRates = new Map<number, number>();
  private automated: AudioParam[] = [];
  /** Effect parameters of the outgoing channel's echo-out (a cut only). */
  private echoOut: AudioParam[] = [];
  private startBeat = 0;

  constructor(
    private readonly ctx: BaseAudioContext,
    private readonly graph: MixGraph,
    private readonly outgoing: RunnerDeck,
    private readonly incoming: RunnerDeck,
    private readonly plan: SplitPlan,
    private readonly events: {
      onIncomingStarted?: () => void;
      onOutgoingStopped?: () => void;
      onFinished?: () => void;
    } = {},
  ) {}

  start(): void {
    const out = this.outgoing.player;
    if (!out.isPlaying) throw new Error('The outgoing deck must be playing');
    out.setKeyLock(true);
    const anchor = out.getAnchor()!;
    this.pendingUntil.outgoing = anchor.ctxTime;

    const startBeat = this.plan.outgoingStartBar * 4;
    const endBeat = startBeat + this.plan.overlapBars * 4;
    this.buildOutgoingTimeline(anchor, startBeat, endBeat);
    this.incomingStart = this.outgoingBeats.get(startBeat)!;
    this.overlapEnd = this.outgoingBeats.get(endBeat)!;

    this.startIncoming(startBeat, endBeat);
    this.queues.incoming.unshift({ at: this.incomingStart, kind: 'started' });
    this.queues.outgoing.push({ at: this.overlapEnd, kind: 'stop' });
    this.startBeat = startBeat;

    setCrossfaderPosition(this.graph, 0);
    if (this.plan.echoOutBar !== undefined) this.ringOut(startBeat + this.plan.echoOutBar * 4);
    for (const lane of this.plan.partLanes ?? []) this.schedulePart(lane, startBeat);
    for (const lane of this.plan.lanes) this.scheduleLane(lane, startBeat);
    if (this.plan.kind === 'cut') {
      const beat = this.outgoingBeats.get(startBeat + 1)! - this.incomingStart;
      this.echoOut = scheduleEchoOut(getChannelFx(this.graph, this.outgoing.id), this.incomingStart, 60 / beat);
    }
  }

  /** Whether the incoming deck is audible yet. */
  incomingStarted(now: number): boolean {
    return now >= this.incomingStart;
  }

  /** Every lane's value at `now`, for showing the automation on the controls. */
  laneValues(now: number): LaneValues {
    const values: LaneValues = { outgoing: {}, incoming: {} };
    const bar = this.barAt(now);
    for (const lane of this.plan.lanes) values[lane.target][lane.control] = laneValueAt(lane, bar);
    // One LOW knob for kick and bassline: it shows the bassline, and leaves the mix there when
    // the user takes over.
    for (const lane of this.plan.partLanes ?? []) {
      if (lane.part === 'bass') values[lane.target].low = 20 * Math.log10(laneValueAt(lane, bar));
    }
    return values;
  }

  /**
   * Clock time of an outgoing beat (beat 0 = its first downbeat), once started. With a loop
   * the beats count along the looped timeline (see OutgoingLoop).
   */
  outgoingBeatTime(beat: number): number | undefined {
    return this.outgoingBeats.get(beat);
  }

  /** When `dispatch` next has work to do; null once finished. */
  nextWakeTime(): number | null {
    if (this.finished) return null;
    const times = (Object.keys(this.queues) as LaneTarget[]).flatMap((deck) => {
      const head = this.queues[deck][0];
      if (!head) return [];
      return [head.kind === 'rate' ? Math.max(head.at - SEND_AHEAD, this.pendingUntil[deck]) : head.at];
    });
    return Math.min(...times, this.finishTime);
  }

  dispatch(now: number): void {
    if (this.finished) return;
    for (const deck of Object.keys(this.queues) as LaneTarget[]) {
      const queue = this.queues[deck];
      while (queue.length > 0) {
        const command = queue[0];
        if (command.kind === 'stop' || command.kind === 'started') {
          if (now < command.at) break;
          if (command.kind === 'stop') this.stopOutgoing();
          else this.events.onIncomingStarted?.();
        } else {
          if (command.at - now > SEND_AHEAD || now < this.pendingUntil[deck]) break;
          const player = this.deckFor(deck).player;
          this.pendingUntil[deck] =
            command.kind === 'jump'
              ? player.scheduleJump(command.at, command.trackTime!, command.rate!)
              : player.scheduleRate(command.at, command.rate!);
        }
        queue.shift();
      }
    }
    if (now >= this.finishTime && this.queues.outgoing.length === 0 && this.queues.incoming.length === 0) {
      this.finished = true;
      this.events.onFinished?.();
    }
  }

  /** Stops the automation where it is; both decks keep playing. */
  cancel(): void {
    const now = this.ctx.currentTime;
    for (const param of this.automated) param.cancelAndHoldAtTime(now);
    if (this.echoOut.length > 0) {
      const fx = getChannelFx(this.graph, this.outgoing.id);
      setFx(fx, fx.settings);
    }
    this.queues.outgoing = [];
    this.queues.incoming = [];
    this.finished = true;
  }

  private deckFor(target: LaneTarget): RunnerDeck {
    return target === 'outgoing' ? this.outgoing : this.incoming;
  }

  /**
   * Clock time of every outgoing beat up to the overlap end, with its tempo ramp. With a loop
   * the beats run along the looped timeline: each time it reaches the loop's end the deck is
   * sent back to the loop's start (a 'jump', which carries the rate from then on).
   */
  private buildOutgoingTimeline(
    anchor: { ctxTime: number; trackTime: number; rate: number },
    startBeat: number,
    endBeat: number,
  ): void {
    const clock = this.outgoing.clock;
    const loop = this.plan.outgoingLoop;
    const trackBeat = (beat: number) => loopedTrackBar(loop, beat / 4) * 4;
    const loopEndBeat = loop ? (loop.startBar + loop.bars) * 4 : Infinity;
    const wrapsAt = (beat: number) => beat >= loopEndBeat && (beat - loopEndBeat) % (loop!.bars * 4) === 0;
    const rampStart = this.plan.outgoingRampStartBar * 4;
    const rampBeats = this.plan.tempo.outgoingRampBars * 4;
    const from = anchor.rate;
    const to = this.plan.tempo.outgoingRate;
    const rateFor = (beat: number) => {
      if (beat < rampStart) return from;
      if (beat - rampStart + 1 >= rampBeats) return to;
      return from * Math.pow(to / from, (beat - rampStart + 1) / rampBeats);
    };

    // From the beat ahead of the deck, or the overlap's first if that is sooner still (a start
    // asked for too late to be on time): never a start without a time.
    let beat = Math.min(Math.floor(clock.beatAt(anchor.trackTime)) + 1, startBeat);
    let time = anchor.ctxTime + (clock.timeOf(beat) - anchor.trackTime) / from;
    let rate = from;
    for (; beat <= endBeat + 1; beat++) {
      this.outgoingBeats.set(beat, time);
      this.outgoingRates.set(beat, rateFor(beat));
      const next = rateFor(beat);
      const playing = trackBeat(beat);
      if (beat < endBeat && wrapsAt(beat)) {
        this.queues.outgoing.push({ at: time, kind: 'jump', trackTime: clock.timeOf(playing), rate: next });
        rate = next;
      } else if (beat <= endBeat && Math.abs(next - rate) > RATE_EPSILON) {
        this.queues.outgoing.push({ at: time, kind: 'rate', rate: next });
        rate = next;
      }
      time += (clock.timeOf(playing + 1) - clock.timeOf(playing)) / rate;
    }
  }

  /**
   * Cues the incoming deck, locks it beat for beat, then eases it to the tempo it stays at. With an
   * intro loop its beats run along the looped timeline: each time it reaches the loop's end
   * while repeats are left, the deck is sent back to the loop's start (a 'jump').
   */
  private startIncoming(startBeat: number, endBeat: number): void {
    const { player } = this.incoming;
    const lag = this.plan.incomingLagBeats ?? 0;
    const clock: BeatClock = { timeOf: (beat) => this.incoming.clock.timeOf(beat + lag), beatAt: (time) => this.incoming.clock.beatAt(time) - lag };
    const loop = this.plan.incomingLoop;
    const firstBeat = this.plan.incomingStartBar * 4;
    const overlapBeats = endBeat - startBeat;
    const { incomingRate, incomingFinalRate, outgoingRate } = this.plan.tempo;
    // The incoming track's rate at the outgoing track's tempo on overlap beat j: the planned one,
    // or on its way there while the outgoing ramp runs on into the overlap.
    const planned = (j: number) => incomingRate * ((this.outgoingRates.get(startBeat + j) ?? outgoingRate) / outgoingRate);
    // Track beat playing at overlap beat j, and how long it lasts in track time.
    const trackBeat = (j: number) => loopedTrackBar(loop, (firstBeat + j) / 4) * 4;
    const beatLength = (j: number) => clock.timeOf(trackBeat(j) + 1) - clock.timeOf(trackBeat(j));
    const wrapsAt = (j: number) => j > 0 && trackBeat(j) !== trackBeat(j - 1) + 1;
    const lockRate = (j: number) =>
      beatLength(j) / (this.outgoingBeats.get(startBeat + j + 1)! - this.outgoingBeats.get(startBeat + j)!);
    this.lockAbandoned = Array.from({ length: overlapBeats }, (_, j) => lockRate(j)).some(
      (rate, j) => Math.abs(rate / planned(j) - 1) > MAX_LOCK_DEVIATION,
    );
    const beatRate = (j: number) => (this.lockAbandoned ? planned(j) : lockRate(j));

    let rate = overlapBeats > 0 ? beatRate(0) : incomingRate;
    player.pause();
    player.setKeyLock(true);
    player.setSemitones(this.plan.incomingSemitones);
    player.setRate(rate);
    player.seek(clock.timeOf(firstBeat));
    player.play(this.incomingStart);
    this.pendingUntil.incoming = this.incomingStart;

    for (let j = 1; j < overlapBeats; j++) {
      const next = beatRate(j);
      const at = this.outgoingBeats.get(startBeat + j)!;
      if (wrapsAt(j)) {
        this.queues.incoming.push({ at, kind: 'jump', trackTime: clock.timeOf(trackBeat(j)), rate: next });
        rate = next;
      } else if (Math.abs(next - rate) > RATE_EPSILON) {
        this.queues.incoming.push({ at, kind: 'rate', rate: next });
        rate = next;
      }
    }

    // After the overlap the incoming track leads (its loop is over by the swap); ease it to its
    // own tempo, or leave it exactly on the held one (the lock's last beat may be a hair off).
    const rampBeats = this.plan.tempo.incomingRampBars * 4;
    let j = overlapBeats;
    let time = this.overlapEnd;
    const from = rate;
    // A loop may wrap for the last time right here, or later on its way.
    const change = (rate: number) => this.queues.incoming.push(wrapsAt(j) ? { at: time, kind: 'jump', trackTime: clock.timeOf(trackBeat(j)), rate } : { at: time, kind: 'rate', rate });
    for (let n = 0; n < rampBeats; n++, j++) {
      rate = from * Math.pow(incomingFinalRate / from, (n + 1) / rampBeats);
      change(rate);
      time += beatLength(j) / rate;
    }
    if (rampBeats === 0 && (wrapsAt(j) || Math.abs(rate - incomingFinalRate) > RATE_EPSILON)) change(incomingFinalRate);
    this.finishTime = time;
  }

  private stopOutgoing(): void {
    const id = this.outgoing.id;
    this.outgoing.player.pause();
    const deck = this.graph.decks[id];
    for (const node of [deck.fader, ...Object.values(deck.parts).flatMap(({ eq, fader }) => [fader, ...Object.values(eq)])]) {
      setParamSmooth(node.gain, 1, this.ctx);
    }
    setParamSmooth(deck.filter.lowpass.frequency, this.ctx.sampleRate / 2, this.ctx);
    settleHighpass(deck.filter.highpass.frequency, 0, this.ctx, PARAM_RESET_SMOOTHING);
    this.events.onOutgoingStopped?.();
  }

  /** Overlap-relative bar at clock time `time` (inverse of barTime). */
  private barAt(time: number): number {
    const beats = [...this.outgoingBeats.keys()];
    let lo = 0;
    let hi = beats.length - 1;
    if (time <= this.outgoingBeats.get(beats[0])!) return (beats[0] - this.startBeat) / 4;
    if (time >= this.outgoingBeats.get(beats[hi])!) return (beats[hi] - this.startBeat) / 4;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (this.outgoingBeats.get(beats[mid])! <= time) lo = mid;
      else hi = mid;
    }
    const a = this.outgoingBeats.get(beats[lo])!;
    const b = this.outgoingBeats.get(beats[hi])!;
    return (beats[lo] + (time - a) / (b - a) - this.startBeat) / 4;
  }

  /** Clock time of an overlap-relative bar, interpolated within the outgoing beat timeline. */
  private barTime(bar: number, startBeat: number): number {
    const beat = startBeat + bar * 4;
    const below = Math.floor(beat);
    const a = this.outgoingBeats.get(below);
    const b = this.outgoingBeats.get(below + 1);
    if (a === undefined || b === undefined) {
      const known = [...this.outgoingBeats.keys()];
      return this.outgoingBeats.get(beat < known[0] ? known[0] : known[known.length - 1])!;
    }
    return a + (b - a) * (beat - below);
  }

  /**
   * The blend is planned from an outgoing deck with its controls at neutral. One that starts
   * elsewhere (a mix stopped half-way, a bass cut by hand) is eased there right away, instead of
   * jumping when its first automated move (at `firstMove`) comes.
   */
  private easeToOpening(param: AudioParam, opening: number, now: number, firstMove: number): void {
    const from = param.value;
    // A high-pass already open stays put: easing it up from 0 Hz thumps (see FILTER_HIGHPASS_MIN_HZ).
    if (from <= FILTER_HIGHPASS_MIN_HZ && opening > 1 && opening <= FILTER_HIGHPASS_MIN_HZ) return;
    if (Math.abs(from - opening) <= OPENING_TOLERANCE * Math.max(1, opening)) return;
    const done = Math.min(now + OPENING_SECONDS, firstMove - OPENING_MARGIN);
    if (done <= now) return;
    param.setValueAtTime(from, now);
    param.linearRampToValueAtTime(opening, done);
  }

  /** A band moves on all parts of a split track, except the lows on a bassline that has its own lane. */
  private bandParams(target: LaneTarget, band: EqBand): AudioParam[] {
    const { drums, bass, music } = this.graph.decks[this.deckFor(target).id].parts;
    const parts = band === 'low' && this.plan.partLanes ? [drums, music] : [drums, bass, music];
    return parts.map(({ eq }) => eq[band].gain);
  }

  /** A lane of one part; a LOW knob turned by hand no longer holds a bassline down. */
  private schedulePart(lane: PartLane, startBeat: number): void {
    const { eq, fader } = this.graph.decks[this.deckFor(lane.target).id].parts[lane.part];
    if (lane.control === 'low') return this.scheduleParam(lane, startBeat, eq.low.gain, eqDbToGain);
    if (lane.part === 'bass') {
      const now = this.ctx.currentTime;
      this.automated.push(eq.low.gain);
      eq.low.gain.cancelAndHoldAtTime(now);
      this.easeToOpening(eq.low.gain, 1, now, now + OPENING_SECONDS + OPENING_MARGIN);
    }
    this.scheduleParam(lane, startBeat, fader.gain, (v) => v);
  }

  /** The last beat before `beat` rings on in an echo. */
  private ringOut(beat: number): void {
    const at = this.outgoingBeats.get(beat)!;
    this.echoOut = scheduleEchoOut(getChannelFx(this.graph, this.outgoing.id), at, 60 / (this.outgoingBeats.get(beat + 1)! - at));
  }

  private scheduleLane(lane: Lane, startBeat: number): void {
    const deck = this.graph.decks[this.deckFor(lane.target).id];
    const targets: { param: AudioParam; value: (v: number) => number }[] =
      lane.control === 'fader'
        ? [{ param: deck.fader.gain, value: (v) => v }]
        : lane.control === 'filter'
          ? [
              {
                param: deck.filter.highpass.frequency,
                // A high-pass sweep starts by jumping from 0 to the lowest cutoff, never by
                // ramping up through the sub-hertz region (see FILTER_HIGHPASS_MIN_HZ).
                value: lane.points.some((point) => point.value > 0)
                  ? (v) => Math.max(FILTER_HIGHPASS_MIN_HZ, filterKnobToCutoffs(v, this.ctx.sampleRate / 2).highpassHz)
                  : (v) => filterKnobToCutoffs(v, this.ctx.sampleRate / 2).highpassHz,
              },
              { param: deck.filter.lowpass.frequency, value: (v) => filterKnobToCutoffs(v, this.ctx.sampleRate / 2).lowpassHz },
            ]
          : this.bandParams(lane.target, lane.control).map((param) => ({ param, value: eqDbToGain }));

    for (const { param, value } of targets) this.scheduleParam(lane, startBeat, param, value);
  }

  private scheduleParam(lane: Lane, startBeat: number, param: AudioParam, value: (v: number) => number): void {
    const now = this.ctx.currentTime;
    this.automated.push(param);
    param.cancelAndHoldAtTime(now);
    // The incoming deck is silent until it starts, so its lanes take their opening value now.
    if (lane.target === 'incoming') param.setValueAtTime(value(lane.points[0].value), now);
    else this.easeToOpening(param, value(lane.points[0].value), now, this.barTime(lane.points[0].bar, startBeat));

    for (let i = 1; i < lane.points.length; i++) {
      const from = lane.points[i - 1];
      const to = lane.points[i];
      const t0 = Math.max(this.barTime(from.bar, startBeat), now);
      const t1 = this.barTime(to.bar, startBeat);
      if (t1 <= t0) {
        param.setValueAtTime(value(to.value), t0);
        continue;
      }
      const curve = new Float32Array(CURVE_POINTS);
      for (let s = 0; s < CURVE_POINTS; s++) {
        curve[s] = value(interpolate(lane, from.value, to.value, s / (CURVE_POINTS - 1)));
      }
      param.setValueCurveAtTime(curve, t0, t1 - t0);
    }
  }
}

/** Dispatch interval for offline renders; well inside the send-ahead window. */
const OFFLINE_TICK = 0.05;

/**
 * Drives a runner inside an OfflineAudioContext render: suspends on a fixed tick (every
 * suspend is registered up front; some implementations refuse new ones while suspended), lets
 * the runner send its commands and waits until the stretchers have them before rendering on.
 */
export async function renderWithRunner(
  ctx: OfflineAudioContext,
  runner: TransitionRunner,
  players: DeckPlayer[],
): Promise<AudioBuffer> {
  const quantum = 128 / ctx.sampleRate;
  const end = ctx.length / ctx.sampleRate;
  const tickQuanta = Math.ceil(OFFLINE_TICK / quantum);
  // Each suspend time is computed from a whole number of render quanta: summing a tick length
  // thousands of times drifts off the quantum grid in floating point, and a suspend off the
  // grid is refused (which used to abort long renders).
  const first = Math.ceil((ctx.currentTime + quantum) / (tickQuanta * quantum));
  for (let n = first; (n * tickQuanta * 128) / ctx.sampleRate < end; n++) {
    const at = (n * tickQuanta * 128) / ctx.sampleRate;
    ctx
      .suspend(at)
      .then(async () => {
        runner.dispatch(ctx.currentTime);
        await Promise.all(players.map((player) => player.settled()));
        await ctx.resume();
      })
      .catch((error: unknown) => {
        console.warn(`[runner] offline suspend at ${at.toFixed(3)} s refused: ${(error as Error).message}`);
      });
  }
  await Promise.all(players.map((player) => player.settled()));
  return ctx.startRendering();
}
