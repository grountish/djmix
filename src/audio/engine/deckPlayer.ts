import { clamp } from './curves';
import type { StretchChange } from 'signalsmith-stretch';
import {
  PARKED_INPUT,
  STRETCH_LEAD,
  STRETCH_OUTPUT_DELAY,
  type StretchFactory,
  type StretchNode,
} from './stretch';
import {
  alignToRenderQuantum,
  ctxTimeAt,
  type PlayheadAnchor,
  rebaseAnchor,
  SCHEDULE_LEAD,
  trackTimeAt,
} from './transport';

/** Length of the fade that mutes a stopped stretcher: short enough to feel instant, no click. */
const GATE_FADE = 0.005;

/**
 * Crossfade at a jump on the buffer path (a loop's wrap). The audio at a loop's end and at its
 * start rarely meet at the same level, and a hard cut between them clicks. The stretcher blends
 * its own jumps over its analysis window and needs none.
 */
export const JUMP_FADE = 0.005;
/**
 * A track can be cued or sent this far (seconds) before its first sample, on a beat the file was
 * cut just after: it then starts that much later, in step with the beat. Further back is its start.
 */
const MAX_LEAD_IN = 0.2;

/** One buffer source with its own gain, so a jump can fade it out under the next one. */
interface Voice {
  source: AudioBufferSourceNode;
  gain: GainNode;
  startsAt: number;
  stopsAt: number;
}

/**
 * Plays an AudioBuffer into a persistent deck channel. The playhead is derived from anchors
 * on the audio clock, so it stays exact across rate changes and scheduled starts.
 *
 * Without key lock the buffer plays through an AudioBufferSourceNode (pitch follows tempo).
 * With key lock it plays through a time-stretcher that keeps pitch, optionally shifted by
 * whole semitones. Both paths follow the same anchors.
 *
 * With key lock, a track whose drums and bassline are known (see setParts) plays as three parts,
 * on three outputs: the drums, the bassline and the music, all the rest. They add up to the track.
 */
export class DeckPlayer {
  private buffer: AudioBuffer | null = null;
  /** The buffer source the playhead follows. */
  private voice: Voice | null = null;
  /** Sources handed over at a jump, still fading out (or due to stop). */
  private retired = new Set<Voice>();
  private stretch: StretchNode | null = null;
  private stretchRunning = false;
  /** Sits behind the stretcher: an immediate stop mutes it here, since parking it lands late. */
  private gate: GainNode | null = null;
  /** Lets the stretcher's bass and music channels through; shut for a track that isn't split. */
  private partsGate: GainNode[] = [];
  private split = false;
  /** Loads run one after another so two quick loads can't mix their audio. */
  private loading: Promise<void> = Promise.resolve();
  private stretchMessages: Promise<unknown> = Promise.resolve();
  /** Playhead segments in clock order; each takes over at its `ctxTime`. */
  private anchors: PlayheadAnchor[] = [];
  private rate = 1;
  private keyLock = false;
  private semitones = 0;
  /** Where the next start plays from; a hair before 0 s it begins that much later (see MAX_LEAD_IN). */
  private pausedAt = 0;
  private playing = false;
  private endTimer: ReturnType<typeof setTimeout> | null = null;

  onEnded?: () => void;

  constructor(
    private readonly ctx: BaseAudioContext,
    private readonly output: AudioNode,
    private readonly createStretch?: StretchFactory,
    private readonly partOutputs?: Record<'bass' | 'music', AudioNode>,
  ) {}

  get audioBuffer(): AudioBuffer | null {
    return this.buffer;
  }

  get duration(): number {
    return this.buffer?.duration ?? 0;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  get isKeyLocked(): boolean {
    return this.keyLock;
  }

  /** Semitones the deck is pitch-shifted by while key lock is on. */
  get keyShift(): number {
    return this.keyLock ? this.semitones : 0;
  }

  /** Current playback rate (the rate in effect now, not a pending change). */
  get currentRate(): number {
    if (!this.playing) return this.rate;
    return this.anchorAt(this.ctx.currentTime).rate;
  }

  /** Whether the track plays in parts (with key lock on). */
  get isSplit(): boolean {
    return this.split;
  }

  /** Loads a track; with a stretch factory the stretcher gets its own copy of the audio. */
  load(buffer: AudioBuffer): Promise<void> {
    this.loading = this.loading.then(async () => {
      this.stop();
      this.buffer = buffer;
      if (!this.createStretch) return;

      if (!this.stretch) await this.connectStretch(this.createStretch);
      this.openParts(false);
      await this.replaceStretchAudio([0, 1].map((c) => channelOf(buffer, c).slice()));
    });
    return this.loading;
  }

  /**
   * Splits the loaded track in three: its drums, its bassline, sample for sample in step with it,
   * and the rest without them. They go through the stretcher as channels of one signal, which
   * keeps them in phase, so they still add up to the track. False when `track` isn't the loaded
   * one (any more), or when the stretcher is playing it already.
   */
  setParts(track: AudioBuffer, parts: Record<'drums' | 'bass', AudioBuffer>): Promise<boolean> {
    const done = this.loading.then(async () => {
      const ready = () => this.buffer === track && !!this.stretch && this.partsGate.length > 0 && !this.stretchRunning;
      const channels: Float32Array[] = [];
      for (const c of [0, 1]) {
        if (!ready()) return false;
        const music = channelOf(track, c).slice();
        for (const [at, part] of [[c, parts.drums], [2 + c, parts.bass]] as const) {
          const samples = new Float32Array(track.length);
          samples.set(channelOf(part, c).subarray(0, track.length));
          for (let i = 0; i < samples.length; i++) music[i] -= samples[i];
          channels[at] = samples;
          // Tens of milliseconds of work each: the mix's own timers get their turn in between.
          await new Promise((resolve) => setTimeout(resolve));
        }
        channels[4 + c] = music;
      }
      if (!ready()) return false;
      this.openParts(true);
      await this.replaceStretchAudio(channels);
      return true;
    });
    this.loading = done.then(() => undefined);
    return done;
  }

  /** Stretcher → gate → the drums (or the whole track) on `output`, bassline and music on their own. */
  private async connectStretch(create: StretchFactory): Promise<void> {
    const { ctx, partOutputs } = this;
    this.stretch = await create(ctx, partOutputs ? 6 : 2);
    this.gate = ctx.createGain();
    this.stretch.connect(this.gate);
    if (!partOutputs) {
      this.gate.connect(this.output);
      return;
    }
    const channels = ctx.createChannelSplitter(6);
    this.gate.connect(channels);
    this.partsGate = [partOutputs.bass, partOutputs.music].map((output) => {
      const gate = ctx.createGain();
      gate.gain.value = 0;
      gate.connect(output);
      return gate;
    });
    [this.output, ...this.partsGate].forEach((output, part) => {
      const stereo = ctx.createChannelMerger(2);
      channels.connect(stereo, 2 * part, 0);
      channels.connect(stereo, 2 * part + 1, 1);
      stereo.connect(output);
    });
  }

  /** Without parts the stretcher repeats the track on their channels: they stay shut. */
  private openParts(split: boolean): void {
    this.split = split;
    for (const gate of this.partsGate) gate.gain.value = split ? 1 : 0;
  }

  private async replaceStretchAudio(channels: Float32Array[]): Promise<void> {
    // Sent together: nothing scheduled in between can find the stretcher empty.
    await Promise.all([
      this.stretch!.dropBuffers(),
      this.stretch!.addBuffers(channels, channels.map((channel) => channel.buffer)),
    ]);
  }

  /**
   * Starts at audio-clock time `when`. Without `when` it starts as soon as the audio thread
   * can honour it exactly. Returns false when there is nothing to play.
   */
  play(when?: number): boolean {
    if (!this.buffer || this.playing) return false;
    const leadIn = Math.max(0, -this.pausedAt) / this.rate;
    this.startOutput((when ?? this.nextChangeTime()) + leadIn, Math.max(0, this.pausedAt));
    this.playing = true;
    return true;
  }

  /** Stops output and keeps the playhead where it is. */
  pause(): void {
    if (!this.playing) return;
    this.pausedAt = this.currentTime();
    this.stopOutput();
    this.playing = false;
  }

  stop(): void {
    this.pause();
    this.pausedAt = 0;
  }

  seek(time: number): void {
    const target = clamp(time, 0, this.duration);
    if (!this.playing) {
      this.pausedAt = time < -MAX_LEAD_IN ? 0 : Math.min(time, this.duration);
      return;
    }
    // Hand over from the old output to the new one at the same instant: no gap.
    const at = this.nextChangeTime();
    this.stopOutput(at);
    this.startOutput(at, target);
  }

  setRate(rate: number): void {
    this.scheduleRate(this.nextChangeTime(), rate);
  }

  /**
   * Changes the rate at audio-clock time `at`, rounded up to a render-quantum edge so the
   * playhead math stays exact; returns the time used. Callers schedule one change at a time,
   * at least the path's lead ahead (the stretcher keeps a single pending change).
   */
  scheduleRate(time: number, rate: number): number {
    const at = alignToRenderQuantum(time, this.ctx.sampleRate);
    this.rate = rate;
    if (!this.playing) return at;

    const now = this.ctx.currentTime;
    while (this.anchors.length > 1 && this.anchors[1].ctxTime <= now) this.anchors.shift();
    const last = this.anchors[this.anchors.length - 1];
    const rebased = rebaseAnchor(last, at, rate);
    if (rebased.ctxTime === last.ctxTime) this.anchors[this.anchors.length - 1] = rebased;
    else this.anchors.push(rebased);

    if (this.keyLock) {
      // While a start is pending this re-issues the start with the new rate.
      this.scheduleStretch({ at: rebased.ctxTime, input: rebased.trackTime, rate });
      this.watchEnd();
    } else if (this.voice) {
      // playbackRate is k-rate: it is read at each block edge. An event exactly on the edge
      // can round to just after it and slip a whole block, so place it half a frame early.
      this.voice.source.playbackRate.setValueAtTime(rate, at - 0.5 / this.ctx.sampleRate);
    }
    return at;
  }

  /**
   * Moves the playhead to `trackTime` at audio-clock time `time` (a loop's jump back), with
   * `rate` from then on; returns the time used, aligned like scheduleRate. Unlike seek() the
   * handover is exact and the playhead math stays right until it happens.
   *
   * The jump lands on a render-quantum edge up to a block after `time`; the target moves on by
   * the same distance, so the track stays in step with the clock `time` was taken from (a
   * loop's wraps would otherwise drift later by up to a block each, and the old source would
   * play that much past a loop's end, into the next beat's attack). A target a hair before 0 s is met by jumping to 0 s that
   * much later.
   */
  scheduleJump(time: number, trackTime: number, rate: number = this.rate): number {
    const at = alignToRenderQuantum(time, this.ctx.sampleRate);
    this.rate = rate;
    if (!this.playing) {
      this.pausedAt = clamp(trackTime, 0, this.duration);
      return at;
    }
    if (trackTime < 0 && trackTime >= -MAX_LEAD_IN) return this.scheduleJump(time - trackTime / rate, 0, rate);

    const now = this.ctx.currentTime;
    while (this.anchors.length > 1 && this.anchors[1].ctxTime <= now) this.anchors.shift();
    const last = this.anchors[this.anchors.length - 1];
    const ctxTime = Math.max(at, last.ctxTime);
    const target = clamp(trackTime + (ctxTime - time) * rate, 0, this.duration);
    const anchor = { ctxTime, trackTime: target, rate };
    if (anchor.ctxTime === last.ctxTime) this.anchors[this.anchors.length - 1] = anchor;
    else this.anchors.push(anchor);

    if (this.keyLock && this.stretch) {
      this.scheduleStretch({ at: anchor.ctxTime, input: target, rate });
      this.watchEnd();
      return at;
    }

    // Buffer path: a second source takes over at the same instant, crossfading over JUMP_FADE.
    const old = this.voice;
    if (old) this.fadeOut(old, anchor.ctxTime);
    this.voice = this.startVoice(anchor.ctxTime, target, rate, old !== null);
    return at;
  }

  /** Key lock keeps pitch while the tempo changes; needs a stretch factory. */
  setKeyLock(enabled: boolean): void {
    if (enabled === this.keyLock) return;
    if (!this.playing) {
      this.keyLock = enabled;
      return;
    }
    if (enabled && !this.stretch) return;
    const at = this.handoverTime(true);
    const position = trackTimeAt(this.anchorAt(at), at);
    this.stopOutput(at);
    this.keyLock = enabled;
    this.startOutput(at, position);
  }

  /** Pitch shift in semitones while key lock is on (e.g. ±1 for harmonic mixing). */
  setSemitones(semitones: number): void {
    this.semitones = semitones;
    if (!this.playing || !this.keyLock) return;
    const at = Math.max(this.handoverTime(false), this.anchors[0].ctxTime);
    this.scheduleStretch({ at, input: trackTimeAt(this.anchorAt(at), at), rate: this.rate });
  }

  /**
   * Resolves once the stretcher has received every change sent so far. Offline rendering
   * can otherwise run past a change before the worklet sees it.
   */
  async settled(): Promise<void> {
    await this.stretchMessages;
  }

  currentTime(): number {
    if (!this.playing) return Math.max(0, this.pausedAt);
    const now = this.ctx.currentTime;
    return Math.min(trackTimeAt(this.anchorAt(now), now), this.duration);
  }

  /** The anchor governing the playhead from now on; null when stopped. */
  getAnchor(): PlayheadAnchor | null {
    if (!this.playing) return null;
    return { ...this.anchors[this.anchors.length - 1] };
  }

  private startOutput(startAt: number, offset: number): void {
    if (this.keyLock && this.stretch) {
      // The stretcher needs its latency as lead time to start exactly.
      const at = Math.max(startAt, this.ctx.currentTime + STRETCH_LEAD);
      this.anchors = [{ ctxTime: at, trackTime: offset, rate: this.rate }];
      this.scheduleStretch({ at, input: offset, rate: this.rate });
      this.openGate(at);
      this.stretchRunning = true;
      this.watchEnd();
      return;
    }

    this.voice = this.startVoice(startAt, offset, this.rate, false);
    this.anchors = [{ ctxTime: startAt, trackTime: offset, rate: this.rate }];
  }

  /** A buffer source with its own gain, starting at `at` (fading in over JUMP_FADE if asked). */
  private startVoice(at: number, offset: number, rate: number, fadeIn: boolean): Voice {
    const source = this.ctx.createBufferSource();
    source.buffer = this.buffer;
    source.playbackRate.value = rate;
    const gain = this.ctx.createGain();
    if (fadeIn) {
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(1, at + JUMP_FADE);
    }
    source.connect(gain);
    gain.connect(this.output);
    const voice: Voice = { source, gain, startsAt: at, stopsAt: Infinity };
    source.onended = () => {
      gain.disconnect();
      if (this.voice !== voice) return;
      this.voice = null;
      this.finish();
    };
    source.start(at, offset);
    return voice;
  }

  /**
   * Hands a source over at `at`: it fades out under the next one and stops. One that would
   * only start at `at` or later (a jump redirected before it landed) never sounds.
   */
  private fadeOut(voice: Voice, at: number): void {
    this.retire(voice);
    if (voice.startsAt >= at) {
      this.stopVoice(voice, voice.startsAt);
      return;
    }
    const { gain } = voice.gain;
    gain.cancelScheduledValues(at);
    gain.setValueAtTime(1, at);
    gain.linearRampToValueAtTime(0, at + JUMP_FADE);
    this.stopVoice(voice, at + JUMP_FADE);
  }

  /** No longer the playhead's source: its end only cleans up. */
  private retire(voice: Voice): void {
    this.retired.add(voice);
    voice.source.onended = () => {
      voice.gain.disconnect();
      this.retired.delete(voice);
    };
  }

  /** Stops a source at `at` unless it already stops earlier. */
  private stopVoice(voice: Voice, at: number): void {
    if (at >= voice.stopsAt) return;
    voice.stopsAt = at;
    try {
      voice.source.stop(at);
    } catch {
      // Already stopped
    }
  }

  /** Stops whichever output is running, now or at `at`. */
  private stopOutput(at?: number): void {
    this.clearEndTimer();
    if (this.stretchRunning && this.stretch) {
      if (at === undefined) this.closeGate();
      this.parkStretch(at ?? this.ctx.currentTime);
      this.stretchRunning = false;
    }

    // Sources still fading out from a jump go too: a pause right before a loop's wrap must not
    // leave the old one playing up to the wrap.
    if (this.voice) this.retire(this.voice);
    this.voice = null;
    for (const voice of [...this.retired]) {
      if (at !== undefined) {
        this.stopVoice(voice, at);
        continue;
      }
      try {
        voice.source.stop();
      } catch {
        // Already stopped
      }
      voice.source.disconnect();
      voice.gain.disconnect();
      this.retired.delete(voice);
    }
  }

  private scheduleStretch({ at, input, rate }: { at: number; input: number; rate: number }): void {
    this.scheduleStretchAt(at, { active: true, input, rate, semitones: this.semitones });
  }

  /**
   * A parking change sent for "now" only takes effect STRETCH_LEAD later: the stretcher has
   * already rendered that far ahead. Without this an immediate stop keeps sounding for ~120 ms,
   * which automix made audible by resetting the channel to neutral the moment it stopped a deck.
   */
  private closeGate(): void {
    if (!this.gate) return;
    const now = this.ctx.currentTime;
    this.gate.gain.cancelScheduledValues(now);
    this.gate.gain.setValueAtTime(this.gate.gain.value, now);
    this.gate.gain.linearRampToValueAtTime(0, now + GATE_FADE);
  }

  /** Lets the stretcher through again from `at`, when a scheduled start begins to sound. */
  private openGate(at: number): void {
    this.gate?.gain.setValueAtTime(1, at);
  }

  /** Silences the stretcher from `at` (see PARKED_INPUT). */
  private parkStretch(at: number): void {
    this.scheduleStretchAt(at, { active: true, input: PARKED_INPUT, rate: 0 });
  }

  /**
   * The stretcher keeps a single pending change: each call replaces whatever was scheduled
   * after now, so callers only ever schedule the next change.
   */
  private scheduleStretchAt(at: number, change: StretchChange): void {
    if (!this.stretch) return;
    this.stretchMessages = this.stretch.schedule({ ...change, output: at - STRETCH_OUTPUT_DELAY });
  }

  /**
   * The stretcher plays silence past the end of the track rather than stopping (it can't
   * hold a stop behind a pending change), so a timer reports the end and stops it.
   */
  private watchEnd(): void {
    this.clearEndTimer();
    // Timers only make sense on a live clock.
    if (typeof AudioContext === 'undefined' || !(this.ctx instanceof AudioContext)) return;
    const end = ctxTimeAt(this.anchors[this.anchors.length - 1], this.duration);
    this.endTimer = setTimeout(() => this.finish(), Math.max(0, (end - this.ctx.currentTime) * 1000));
  }

  private finish(): void {
    this.clearEndTimer();
    if (this.stretchRunning) {
      this.closeGate();
      this.parkStretch(this.ctx.currentTime);
    }
    this.stretchRunning = false;
    this.playing = false;
    this.pausedAt = 0;
    this.onEnded?.();
  }

  private clearEndTimer(): void {
    if (this.endTimer !== null) {
      clearTimeout(this.endTimer);
      this.endTimer = null;
    }
  }

  /** Latest segment in effect at `ctxTime`; the first one while a start is still pending. */
  private anchorAt(ctxTime: number): PlayheadAnchor {
    for (let i = this.anchors.length - 1; i > 0; i--) {
      if (this.anchors[i].ctxTime <= ctxTime) return this.anchors[i];
    }
    return this.anchors[0];
  }

  private nextChangeTime(): number {
    const lead = this.keyLock ? STRETCH_LEAD : SCHEDULE_LEAD;
    return alignToRenderQuantum(this.ctx.currentTime + lead, this.ctx.sampleRate);
  }

  /** Time for a change that may involve the stretcher (switching to it, or re-pitching it). */
  private handoverTime(involvesStretch: boolean): number {
    const lead = involvesStretch || this.keyLock ? STRETCH_LEAD + SCHEDULE_LEAD : SCHEDULE_LEAD;
    return alignToRenderQuantum(this.ctx.currentTime + lead, this.ctx.sampleRate);
  }
}

/** A channel of a buffer; a mono one gives its only channel for both sides. */
function channelOf(buffer: AudioBuffer, channel: number): Float32Array {
  return buffer.getChannelData(Math.min(channel, buffer.numberOfChannels - 1));
}
