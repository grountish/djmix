import * as webAudio from 'node-web-audio-api';
import { beforeAll, describe, expect, it } from 'vitest';
import { analyzeAudio } from '../analysis/analyzeAudio';
import { applyBiquad, BUTTERWORTH4_Q, filtfilt, highpass, lowpass } from '../analysis/dsp';
import { synthesizeTrack, type SyntheticSection } from '../analysis/syntheticTrack';
import type { AudioAnalysis } from '../analysis/types';
import { constantClock } from '../analysis/beatClock';
import { createOfflineMix } from '../engine/offlineMix';
import type { MixGraph } from '../engine/mixGraph';
import { createStretchNode } from '../engine/stretch';
import { kickPhaseOffset } from './metrics';
import { swapBasslineOnly } from './bassSwap';
import { bridgePlan, type BridgeStyle } from './bridge';
import { planTransition, type TransitionPlan } from './planner';
import { renderWithRunner, TransitionRunner } from './runner';
import type { SplitPlan } from './splitPlan';
import { trackClock } from './trackClock';
import { measureLevels } from './trackLevels';

const SAMPLE_RATE = 44100;
const FULL = { kick: true, clap: true, hats: true, bass: true, chords: true };
// Both test tracks share the same chords; pin the key so this tests the runner, not detection.
const A_MINOR = { tonic: 9, mode: 'minor', camelot: '8A', confidence: 1, source: 'tag' } as const;

beforeAll(() => {
  (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode ??= webAudio.AudioWorkletNode;
});

function track(bpm: number, sections: SyntheticSection[]): { channels: Float32Array[]; analysis: AudioAnalysis } {
  const synth = synthesizeTrack({ bpm, firstDownbeat: 0.25, sections });
  const channels = synth.channels.map((c) => c.map((v) => v * 0.5));
  return { channels, analysis: { ...analyzeAudio(channels, SAMPLE_RATE), key: A_MINOR } };
}

/** Signed distance between two beat phases, in seconds. */
function phase(time: number, beat0: number, period: number): number {
  return ((((time - beat0) % period) + period * 1.5) % period) - period / 2;
}

describe('transition runner', () => {
  it('beat-locks the incoming track, swaps the basslines and returns to native tempo', async () => {
    const outgoing = track(124, [
      { bars: 8, kick: true, hats: true },
      { bars: 16, ...FULL },
      { bars: 16, kick: true, hats: true, bass: true, chords: true },
    ]);
    const incoming = track(128, [
      { bars: 16, kick: true, hats: true },
      { bars: 16, ...FULL },
      { bars: 8, kick: true, hats: true },
    ]);

    const seconds = 70;
    const ctx = new webAudio.OfflineAudioContext({
      numberOfChannels: 4,
      length: seconds * SAMPLE_RATE,
      sampleRate: SAMPLE_RATE,
    });
    const mix = createOfflineMix(ctx, ctx.createGain(), createStretchNode);
    // Channels: 0/1 = incoming/outgoing before the EQ (timing), 2/3 = after their faders (levels).
    const taps = ctx.createChannelMerger(4);
    mix.graph.decks.B.input.connect(taps, 0, 0);
    mix.graph.decks.A.input.connect(taps, 0, 1);
    mix.graph.decks.B.fader.connect(taps, 0, 2);
    mix.graph.decks.A.fader.connect(taps, 0, 3);
    taps.connect(ctx.destination);

    const toBuffer = (channels: Float32Array[]) => {
      const buffer = ctx.createBuffer(2, channels[0].length, SAMPLE_RATE);
      channels.forEach((c, i) => buffer.getChannelData(i).set(c));
      return buffer;
    };
    await mix.decks.A.load(toBuffer(outgoing.channels));
    await mix.decks.B.load(toBuffer(incoming.channels));
    mix.decks.A.setKeyLock(true);
    mix.decks.A.seek(30);
    mix.decks.A.play(0);

    const plan = planTransition({
      outgoing: { analysis: outgoing.analysis, trackTime: 30, rate: 1, semitones: 0 },
      incoming: { analysis: incoming.analysis },
    });
    expect(plan.kind).toBe('blend');
    expect(plan.overlapBars).toBe(16);
    expect(plan.outgoingStartBar).toBe(24);
    // Cued one phrase before its drop, so the drop lands on the bass swap (bar 8 of 16).
    expect(plan.incomingStartBar).toBe(8);
    expect(plan.bassSwapBar).toBe(8);

    const events: Record<string, number> = {};
    const at = (name: string) => () => (events[name] = ctx.currentTime);
    const runner = new TransitionRunner(
      ctx,
      mix.graph,
      { id: 'A', player: mix.decks.A, clock: trackClock(outgoing.analysis) },
      { id: 'B', player: mix.decks.B, clock: trackClock(incoming.analysis) },
      plan,
      { onIncomingStarted: at('started'), onOutgoingStopped: at('stopped'), onFinished: at('finished') },
    );
    runner.start();

    // The controls can show the automation: before the overlap the incoming deck is held
    // silent with its lows killed, the outgoing deck untouched.
    const before = runner.laneValues(runner.incomingStart - 1);
    expect(runner.incomingStarted(runner.incomingStart - 1)).toBe(false);
    expect(before.incoming).toMatchObject({ fader: 0, low: -Infinity });
    expect(before.outgoing).toMatchObject({ fader: 1, low: 0, filter: 0 });

    const out = await renderWithRunner(ctx, runner, [mix.decks.A, mix.decks.B]);
    expect(runner.finished).toBe(true);
    expect(mix.decks.A.isPlaying).toBe(false);
    expect(events.started).toBeGreaterThanOrEqual(runner.incomingStart);
    expect(events.started).toBeLessThan(runner.incomingStart + 0.1);
    expect(events.stopped).toBeGreaterThanOrEqual(runner.overlapEnd);
    expect(events.finished).toBeGreaterThanOrEqual(runner.finishTime);

    // After the overlap the incoming deck is at unity and the outgoing one faded out.
    const after = runner.laneValues(runner.overlapEnd + 1);
    expect(after.incoming).toMatchObject({ fader: 1, low: 0, mid: 0, high: 0 });
    expect(after.outgoing.fader).toBe(0);

    const slice = (channel: number, from: number, to: number) =>
      out.getChannelData(channel).slice(Math.round(from * SAMPLE_RATE), Math.round(to * SAMPLE_RATE));

    // Both decks play the overlap at the meeting tempo with their kicks on the same beats.
    const from = runner.incomingStart + 1;
    const to = runner.overlapEnd - 1;
    const inc = analyzeAudio([slice(0, from, to)], SAMPLE_RATE);
    const outg = analyzeAudio([slice(1, from, to)], SAMPLE_RATE);
    expect(inc.bpm).toBeCloseTo(plan.tempo.meetBpm, 1);
    expect(outg.bpm).toBeCloseTo(plan.tempo.meetBpm, 1);
    expect(Math.abs(phase(inc.firstBeatTime, outg.firstBeatTime, 60 / plan.tempo.meetBpm))).toBeLessThan(0.002);

    // Incoming phrase lines land on outgoing phrase lines: incoming bar 8 at outgoing bar 24.
    expect(runner.incomingStart).toBeCloseTo(runner.outgoingBeatTime(24 * 4)!, 6);

    // One deck owns the low end at a time: before the swap only the outgoing bass and kick
    // sound, after it only the incoming kick (both decks play kicks throughout the overlap).
    const lowLevel = (channel: number, startBar: number, endBar: number) => {
      const t0 = runner.outgoingBeatTime((24 + startBar) * 4)!;
      const t1 = runner.outgoingBeatTime((24 + endBar) * 4)!;
      const low = filtfilt(slice(channel, t0, t1), BUTTERWORTH4_Q.map((q) => lowpass(150, SAMPLE_RATE, q)));
      return 10 * Math.log10(low.reduce((s, v) => s + v * v, 0) / low.length + 1e-12);
    };
    // (The killed deck still leaks its mid band's bottom octave around the 200 Hz crossover.)
    const swap = plan.bassSwapBar;
    expect(lowLevel(2, 0, swap - 1) - lowLevel(3, 0, swap - 1)).toBeLessThan(-24);
    expect(lowLevel(3, swap + 1, 12) - lowLevel(2, swap + 1, 12)).toBeLessThan(-24);

    // The incoming track ends the ramp at its own tempo.
    const tail = analyzeAudio([slice(0, runner.finishTime + 0.5, seconds - 0.5)], SAMPLE_RATE);
    expect(Math.abs(tail.bpm - 128)).toBeLessThan(0.2);
  }, 180000);

  it('loops the outgoing track under the blend when it has too few bars left', async () => {
    // 32 bars: by bar 18 only 8 bars of blend would fit, so the last kick phrase (bars 25–32)
    // repeats once under a 16-bar blend.
    const outgoing = track(124, [
      { bars: 8, kick: true, hats: true },
      { bars: 16, ...FULL },
      { bars: 8, kick: true, hats: true, bass: true, chords: true },
    ]);
    const incoming = track(128, [
      { bars: 16, kick: true, hats: true },
      { bars: 16, ...FULL },
      { bars: 8, kick: true, hats: true },
    ]);

    const seconds = 90;
    const ctx = new webAudio.OfflineAudioContext({ numberOfChannels: 2, length: seconds * SAMPLE_RATE, sampleRate: SAMPLE_RATE });
    const mix = createOfflineMix(ctx, ctx.createGain(), createStretchNode);
    // Channels: 0 = incoming, 1 = outgoing, both before the EQ.
    const taps = ctx.createChannelMerger(2);
    mix.graph.decks.B.input.connect(taps, 0, 0);
    mix.graph.decks.A.input.connect(taps, 0, 1);
    taps.connect(ctx.destination);
    const toBuffer = (channels: Float32Array[]) => {
      const buffer = ctx.createBuffer(2, channels[0].length, SAMPLE_RATE);
      channels.forEach((c, i) => buffer.getChannelData(i).set(c));
      return buffer;
    };
    await mix.decks.A.load(toBuffer(outgoing.channels));
    await mix.decks.B.load(toBuffer(incoming.channels));
    mix.decks.A.setKeyLock(true);
    mix.decks.A.seek(35);
    mix.decks.A.play(0);

    const plan = planTransition({
      outgoing: { analysis: outgoing.analysis, trackTime: 35, rate: 1, semitones: 0 },
      incoming: { analysis: incoming.analysis },
    });
    expect(plan.kind).toBe('blend');
    expect(plan.overlapBars).toBe(16);
    expect(plan.outgoingStartBar).toBe(24);
    expect(plan.outgoingLoop).toEqual({ startBar: 24, bars: 8 });

    const events: Record<string, number> = {};
    const at = (name: string) => () => (events[name] = ctx.currentTime);
    const runner = new TransitionRunner(
      ctx,
      mix.graph,
      { id: 'A', player: mix.decks.A, clock: trackClock(outgoing.analysis) },
      { id: 'B', player: mix.decks.B, clock: trackClock(incoming.analysis) },
      plan,
      { onOutgoingStopped: at('stopped'), onFinished: at('finished') },
    );
    runner.start();
    // The looped timeline runs past the track's 32 bars, one beat after another.
    const beat = (n: number) => runner.outgoingBeatTime(n)!;
    expect(beat(40 * 4)).toBeGreaterThan(beat(32 * 4));
    expect(beat(32 * 4 + 1) - beat(32 * 4)).toBeCloseTo(beat(31 * 4 + 1) - beat(31 * 4), 4);

    const out = await renderWithRunner(ctx, runner, [mix.decks.A, mix.decks.B]);
    expect(runner.finished).toBe(true);
    expect(mix.decks.A.isPlaying).toBe(false);
    expect(events.stopped).toBeGreaterThanOrEqual(runner.overlapEnd);

    const slice = (channel: number, from: number, to: number) =>
      out.getChannelData(channel).slice(Math.round(from * SAMPLE_RATE), Math.round(to * SAMPLE_RATE));
    const db = (samples: Float32Array) => 10 * Math.log10(samples.reduce((s, v) => s + v * v, 0) / samples.length + 1e-12);

    // Past its last bar the outgoing deck still plays (the loop), then stops with the blend.
    const firstPass = slice(1, beat(24 * 4), beat(32 * 4));
    const secondPass = slice(1, beat(32 * 4), beat(40 * 4));
    expect(db(secondPass)).toBeGreaterThan(db(firstPass) - 3);
    expect(db(slice(1, runner.overlapEnd + 0.3, runner.overlapEnd + 2))).toBeLessThan(db(firstPass) - 40);

    // The repeat is the same phrase: its envelope follows the first pass almost exactly.
    const envelope = (samples: Float32Array) => {
      const hop = Math.round(0.01 * SAMPLE_RATE);
      const frames = Math.floor(samples.length / hop);
      return Float64Array.from({ length: frames }, (_, f) => {
        let sum = 0;
        for (let i = f * hop; i < (f + 1) * hop; i++) sum += samples[i] * samples[i];
        return Math.sqrt(sum / hop);
      });
    };
    const correlation = (a: Float64Array, b: Float64Array) => {
      const n = Math.min(a.length, b.length);
      const mean = (x: Float64Array) => x.subarray(0, n).reduce((s, v) => s + v, 0) / n;
      const ma = mean(a);
      const mb = mean(b);
      let num = 0;
      let da = 0;
      let dbb = 0;
      for (let i = 0; i < n; i++) {
        num += (a[i] - ma) * (b[i] - mb);
        da += (a[i] - ma) ** 2;
        dbb += (b[i] - mb) ** 2;
      }
      return num / Math.sqrt(da * dbb);
    };
    expect(correlation(envelope(firstPass), envelope(secondPass))).toBeGreaterThan(0.9);

    // Both decks keep the meeting tempo with their kicks together through the looped bars. The
    // looped deck is read grid-free: a tempo estimate over a few looped bars wobbles by more
    // than the timing it would check (a jump landing a render quantum late read 1.2 ms here).
    const from = beat(32 * 4) + 0.5;
    const to = runner.overlapEnd - 0.5;
    const inc = analyzeAudio([slice(0, from, to)], SAMPLE_RATE);
    expect(inc.bpm).toBeCloseTo(plan.tempo.meetBpm, 1);
    const kicks = kickPhaseOffset(slice(0, from, to), slice(1, from, to), SAMPLE_RATE, 60 / plan.tempo.meetBpm);
    expect(kicks.correlation).toBeGreaterThan(0.8);
    expect(Math.abs(kicks.offsetMs)).toBeLessThan(0.5);
  }, 180000);

  it('keeps a file cut just after its first beat in step, from its start and at each loop back to it', async () => {
    const outgoing = track(124, [{ bars: 8, ...FULL }, { bars: 24, kick: true, hats: true, bass: true, chords: true }]);
    const whole = synthesizeTrack({ bpm: 126, firstDownbeat: 0.25, sections: [{ bars: 8, kick: true, hats: true }, { bars: 16, ...FULL }] });
    const channels = whole.channels.map((c) => c.slice(Math.round(0.29 * SAMPLE_RATE)).map((v) => v * 0.5));
    const analysis = { ...analyzeAudio(channels, SAMPLE_RATE), key: A_MINOR };
    expect(analysis.firstBeatTime).toBeCloseTo(-0.04, 2);

    const seconds = 60;
    const ctx = new webAudio.OfflineAudioContext({ numberOfChannels: 2, length: seconds * SAMPLE_RATE, sampleRate: SAMPLE_RATE });
    const mix = createOfflineMix(ctx, ctx.createGain(), createStretchNode);
    const taps = ctx.createChannelMerger(2);
    mix.graph.decks.B.input.connect(taps, 0, 0);
    mix.graph.decks.A.input.connect(taps, 0, 1);
    taps.connect(ctx.destination);
    const toBuffer = (samples: Float32Array[]) => {
      const buffer = ctx.createBuffer(2, samples[0].length, SAMPLE_RATE);
      samples.forEach((c, i) => buffer.getChannelData(i).set(c));
      return buffer;
    };
    await mix.decks.A.load(toBuffer(outgoing.channels));
    await mix.decks.B.load(toBuffer(channels));
    mix.decks.A.setKeyLock(true);
    mix.decks.A.seek(22);
    mix.decks.A.play(0);
    const planned = planTransition({
      outgoing: { analysis: outgoing.analysis, trackTime: 22, rate: 1, semitones: 0 },
      incoming: { analysis },
    });
    // From its first bar, whose first four are played three times.
    const plan: TransitionPlan = { ...planned, incomingStartBar: 0, incomingLoop: { startBar: 0, bars: 4, repeats: 2 } };
    expect(plan.overlapBars).toBeGreaterThanOrEqual(16);
    const runner = new TransitionRunner(
      ctx,
      mix.graph,
      { id: 'A', player: mix.decks.A, clock: trackClock(outgoing.analysis) },
      { id: 'B', player: mix.decks.B, clock: trackClock(analysis) },
      plan,
    );
    runner.start();
    const out = await renderWithRunner(ctx, runner, [mix.decks.A, mix.decks.B]);
    const bar = (n: number) => runner.outgoingBeatTime((plan.outgoingStartBar + n) * 4)!;
    for (const from of [0, 4, 8, 12]) {
      const [incoming, playing] = [0, 1].map((channel) =>
        out.getChannelData(channel).slice(Math.round((bar(from) + 0.3) * SAMPLE_RATE), Math.round((bar(from + 4) - 0.2) * SAMPLE_RATE)),
      );
      const kicks = kickPhaseOffset(incoming, playing, SAMPLE_RATE, 60 / plan.tempo.meetBpm);
      expect(kicks.correlation).toBeGreaterThan(0.8);
      expect(Math.abs(kicks.offsetMs)).toBeLessThan(1);
    }
  }, 180000);

  it('holds the incoming intro on a loop while it fades in (loop style), then plays on into its drop', async () => {
    const outgoing = track(124, [
      { bars: 8, kick: true, hats: true },
      { bars: 24, ...FULL },
      { bars: 16, kick: true, hats: true, bass: true, chords: true },
    ]);
    // An 8-bar intro: a blend would bring the drop in a quarter of the way into the overlap.
    const incoming = track(126, [
      { bars: 8, kick: true, hats: true },
      { bars: 16, ...FULL },
      { bars: 8, kick: true, hats: true },
    ]);

    const seconds = 95;
    const ctx = new webAudio.OfflineAudioContext({ numberOfChannels: 2, length: seconds * SAMPLE_RATE, sampleRate: SAMPLE_RATE });
    const mix = createOfflineMix(ctx, ctx.createGain(), createStretchNode);
    // Channels: 0 = incoming, 1 = outgoing, both before the EQ.
    const taps = ctx.createChannelMerger(2);
    mix.graph.decks.B.input.connect(taps, 0, 0);
    mix.graph.decks.A.input.connect(taps, 0, 1);
    taps.connect(ctx.destination);
    const toBuffer = (channels: Float32Array[]) => {
      const buffer = ctx.createBuffer(2, channels[0].length, SAMPLE_RATE);
      channels.forEach((c, i) => buffer.getChannelData(i).set(c));
      return buffer;
    };
    await mix.decks.A.load(toBuffer(outgoing.channels));
    await mix.decks.B.load(toBuffer(incoming.channels));
    mix.decks.A.setKeyLock(true);
    mix.decks.A.seek(12);
    mix.decks.A.play(0);

    const plan = planTransition({
      outgoing: { analysis: outgoing.analysis, trackTime: 12, rate: 1, semitones: 0 },
      incoming: { analysis: incoming.analysis },
      style: 'loop',
    });
    expect(plan.kind).toBe('blend');
    expect(plan.overlapBars).toBe(32);
    expect(plan.incomingStartBar).toBe(0);
    expect(plan.incomingLoop).toEqual({ startBar: 0, bars: 8, repeats: 1 });
    // The intro plays twice, so the drop (track bar 8) lands on the swap at overlap bar 16.
    expect(plan.bassSwapBar).toBe(16);
    expect(plan.warnings).toEqual([]);

    const runner = new TransitionRunner(
      ctx,
      mix.graph,
      { id: 'A', player: mix.decks.A, clock: trackClock(outgoing.analysis) },
      { id: 'B', player: mix.decks.B, clock: trackClock(incoming.analysis) },
      plan,
    );
    runner.start();
    expect(runner.lockAbandoned).toBe(false);
    const out = await renderWithRunner(ctx, runner, [mix.decks.A, mix.decks.B]);
    expect(runner.finished).toBe(true);
    expect(runner.finishTime).toBeLessThan(seconds - 1);

    const start = plan.outgoingStartBar;
    const bar = (n: number) => runner.outgoingBeatTime((start + n) * 4)!;
    const slice = (channel: number, from: number, to: number) =>
      out.getChannelData(channel).slice(Math.round(from * SAMPLE_RATE), Math.round(to * SAMPLE_RATE));
    const db = (samples: Float32Array) => 10 * Math.log10(samples.reduce((s, v) => s + v * v, 0) / samples.length + 1e-12);

    // Overlap bars 0–8 and 8–16 are the intro twice; the drop (bass, clap, chords) comes after.
    const firstPass = slice(0, bar(0) + 0.1, bar(8) - 0.1);
    const secondPass = slice(0, bar(8) + 0.1, bar(16) - 0.1);
    const drop = slice(0, bar(16) + 0.1, bar(24) - 0.1);
    expect(Math.abs(db(secondPass) - db(firstPass))).toBeLessThan(1.5);
    expect(db(drop)).toBeGreaterThan(db(firstPass) + 3);

    // Through the jump back the incoming kicks stay on the outgoing ones (grid-free, as above:
    // a jump landing a render quantum late read 1.1–1.6 ms here).
    for (const [from, to] of [
      [bar(8) + 0.5, bar(16) - 0.5],
      [bar(16) + 0.5, bar(24) - 0.5],
    ]) {
      const kicks = kickPhaseOffset(slice(1, from, to), slice(0, from, to), SAMPLE_RATE, 60 / plan.tempo.meetBpm);
      expect(kicks.correlation).toBeGreaterThan(0.8);
      expect(Math.abs(kicks.offsetMs)).toBeLessThan(0.5);
    }
  }, 180000);

  /** Two decks loaded and A playing from `seconds` before its end, with the beat taps of both. */
  async function lateMix(outgoing: ReturnType<typeof track>, incoming: ReturnType<typeof track>, secondsLeft: number, holdBpm: number | null = null) {
    const ctx = new webAudio.OfflineAudioContext({ numberOfChannels: 3, length: 60 * SAMPLE_RATE, sampleRate: SAMPLE_RATE });
    const master = ctx.createGain();
    const mix = createOfflineMix(ctx, master, createStretchNode);
    // Channels: 0/1 = incoming/outgoing before the EQ, 2 = the master.
    const taps = ctx.createChannelMerger(3);
    mix.graph.decks.B.input.connect(taps, 0, 0);
    mix.graph.decks.A.input.connect(taps, 0, 1);
    master.connect(taps, 0, 2);
    taps.connect(ctx.destination);
    for (const [deck, { channels }] of [['A', outgoing], ['B', incoming]] as const) {
      const buffer = ctx.createBuffer(2, channels[0].length, SAMPLE_RATE);
      channels.forEach((c, i) => buffer.getChannelData(i).set(c));
      await mix.decks[deck].load(buffer);
    }
    const trackTime = mix.decks.A.duration - secondsLeft;
    mix.decks.A.setKeyLock(true);
    mix.decks.A.seek(trackTime);
    mix.decks.A.play(0);
    const plan = planTransition({
      outgoing: { analysis: outgoing.analysis, trackTime, rate: 1, semitones: 0 },
      incoming: { analysis: incoming.analysis },
      timing: 'now',
      policy: { holdBpm },
    });
    const runner = new TransitionRunner(
      ctx,
      mix.graph,
      { id: 'A', player: mix.decks.A, clock: trackClock(outgoing.analysis) },
      { id: 'B', player: mix.decks.B, clock: trackClock(incoming.analysis) },
      plan,
    );
    return { ctx, mix, plan, runner };
  }

  it('Mix now blends in the last seconds, beat-locked while the tempo ramp still runs', async () => {
    // 120 into 132 BPM with 5 s left: the outgoing track jumps back at its end, both decks ease
    // to the meeting tempo during the blend, and their kicks stay together all the way.
    const sections: SyntheticSection[] = [{ bars: 8, kick: true, hats: true }, { bars: 16, ...FULL }];
    const { ctx, mix, plan, runner } = await lateMix(track(120, sections), track(132, sections), 5);
    expect(plan.kind).toBe('blend');
    expect(plan.outgoingLoop).toBeDefined();
    expect(plan.outgoingRampStartBar + plan.tempo.outgoingRampBars).toBeGreaterThan(plan.outgoingStartBar);
    runner.start();
    expect(runner.lockAbandoned).toBe(false);
    expect(runner.incomingStart).toBeLessThan(5);

    // The beats get shorter through the first bars of the blend, then hold the meeting tempo.
    const start = plan.outgoingStartBar * 4;
    const beat = (n: number) => runner.outgoingBeatTime(start + n)!;
    const bpmAt = (n: number) => 60 / (beat(n + 1) - beat(n));
    expect(bpmAt(0)).toBeLessThan(plan.tempo.meetBpm - 2);
    const last = plan.overlapBars * 4 - 1;
    expect(bpmAt(last)).toBeCloseTo(plan.tempo.meetBpm, 1);

    const out = await renderWithRunner(ctx, runner, [mix.decks.A, mix.decks.B]);
    const slice = (channel: number, from: number, to: number) =>
      out.getChannelData(channel).slice(Math.round(from * SAMPLE_RATE), Math.round(to * SAMPLE_RATE));
    for (const [from, to] of [[4, 20], [20, 40]]) {
      const kicks = kickPhaseOffset(slice(0, beat(from), beat(to)), slice(1, beat(from), beat(to)), SAMPLE_RATE, (beat(to) - beat(from)) / (to - from));
      expect(kicks.correlation).toBeGreaterThan(0.8);
      expect(Math.abs(kicks.offsetMs)).toBeLessThan(1);
    }
  }, 180000);

  it('a held tempo stays after the mix', async () => {
    const sections: SyntheticSection[] = [{ bars: 8, kick: true, hats: true }, { bars: 16, ...FULL }];
    const incoming = track(128, sections);
    const { ctx, mix, plan, runner } = await lateMix(track(124, sections), incoming, 5, 130);
    expect(plan.tempo.meetBpm).toBe(130);
    runner.start();
    await renderWithRunner(ctx, runner, [mix.decks.A, mix.decks.B]);
    expect(runner.finished).toBe(true);
    expect(mix.decks.B.currentRate).toBeCloseTo(130 / incoming.analysis.bpm, 9);
  }, 180000);

  it('hands over with an echo tail when the tempos are too far apart to blend', async () => {
    const sections: SyntheticSection[] = [{ bars: 8, kick: true, hats: true }, { bars: 16, ...FULL }];
    const { ctx, mix, plan, runner } = await lateMix(track(120, sections), track(174, sections), 12);
    expect(plan.kind).toBe('cut');
    runner.start();
    // Take the incoming track away, so the master carries what is left of the outgoing one.
    mix.graph.decks.B.crossfade.gain.value = 0;
    const out = await renderWithRunner(ctx, runner, [mix.decks.A, mix.decks.B]);
    // Above the bass: the echo has none, so it can't get in the incoming track's way.
    const master = Float32Array.from(out.getChannelData(2));
    for (let i = 0; i < 2; i++) applyBiquad(master, highpass(250, SAMPLE_RATE));
    const level = (from: number, to: number) => {
      const samples = master.slice(Math.round(from * SAMPLE_RATE), Math.round(to * SAMPLE_RATE));
      return 10 * Math.log10(samples.reduce((s, v) => s + v * v, 0) / samples.length + 1e-12);
    };
    const cut = runner.incomingStart;
    const before = level(cut - 0.5, cut);
    expect(level(cut + 0.02, cut + 0.52)).toBeGreaterThan(before - 12);
    expect(level(cut + 1.5, cut + 2)).toBeLessThan(level(cut + 0.02, cut + 0.52) - 10);
    expect(level(cut + 5, cut + 6)).toBeLessThan(-80);
  }, 180000);

  it("doesn't chase beat-lock rates when the two beat clocks disagree", async () => {
    // 120 → 123 BPM meeting at 121.5; the incoming clock is either right or miscounts beats
    // as 8/7 of its tempo (the drift tracker's old off-beat slip).
    const lockFor = async (incomingClockBpm: number) => {
      const ctx = new webAudio.OfflineAudioContext({ numberOfChannels: 2, length: SAMPLE_RATE, sampleRate: SAMPLE_RATE });
      const mix = createOfflineMix(ctx);
      const silence = ctx.createBuffer(2, 120 * SAMPLE_RATE, SAMPLE_RATE);
      await mix.decks.A.load(silence);
      await mix.decks.B.load(silence);
      mix.decks.A.play(0);
      const plan = {
        kind: 'blend',
        tempo: { canBlend: true, meetBpm: 121.5, outgoingRate: 121.5 / 120, incomingRate: 121.5 / 123, incomingFinalRate: 1, outgoingRampBars: 0, incomingRampBars: 2 },
        overlapBars: 8,
        outgoingStartBar: 8,
        outgoingRampStartBar: 8,
        incomingStartBar: 0,
        bassSwapBar: 4,
        incomingSemitones: 0,
        harmonic: { score: 1, outgoingKey: '8A', incomingKey: '8A' },
        lanes: [],
        warnings: [],
      } satisfies TransitionPlan;
      const runner = new TransitionRunner(
        ctx,
        mix.graph,
        { id: 'A', player: mix.decks.A, clock: constantClock(0, 60 / 120) },
        { id: 'B', player: mix.decks.B, clock: constantClock(0, 60 / incomingClockBpm) },
        plan,
      );
      runner.start();
      return { abandoned: runner.lockAbandoned, rate: mix.decks.B.currentRate };
    };

    expect(await lockFor(123)).toEqual({ abandoned: false, rate: expect.closeTo(121.5 / 123, 6) });
    // Chasing the broken clock would play the incoming track at 121.5 / 140.6: 14% slow.
    expect(await lockFor((123 * 8) / 7)).toEqual({ abandoned: true, rate: expect.closeTo(121.5 / 123, 6) });
  });
});

describe('a mix between two split tracks', () => {
  const PARTS = ['drums', 'bass', 'music'] as const;
  const drums = { kick: true, clap: true, hats: true };
  type Song = ReturnType<typeof song>;

  /** A track and its parts; the chords are its music. */
  function song(bpm: number, sections: SyntheticSection[]) {
    const full = track(bpm, sections);
    const without = (cut: Partial<SyntheticSection>) => track(bpm, sections.map((section) => ({ ...section, ...cut }))).channels;
    const [drumsAndMusic, beat] = [without({ bass: false }), without({ bass: false, chords: false })];
    return { ...full, drums: beat, bass: full.channels.map((c, side) => c.map((v, i) => v - drumsAndMusic[side][i])) };
  }

  /** Two decks holding split tracks, A playing from `from`; every part of each is tapped on its own, after its fader. */
  async function setUp(outgoing: Song, incoming: Song, from: number, seconds: number) {
    const ctx = new webAudio.OfflineAudioContext({ numberOfChannels: 6, length: seconds * SAMPLE_RATE, sampleRate: SAMPLE_RATE });
    const mix = createOfflineMix(ctx, ctx.createGain(), createStretchNode);
    const taps = ctx.createChannelMerger(6);
    (['A', 'B'] as const).forEach((id, deck) => PARTS.forEach((part, i) => mix.graph.decks[id].parts[part].fader.connect(taps, 0, deck * 3 + i)));
    taps.connect(ctx.destination);
    const toBuffer = (channels: Float32Array[]) => {
      const buffer = ctx.createBuffer(2, channels[0].length, SAMPLE_RATE);
      channels.forEach((c, i) => buffer.getChannelData(i).set(c));
      return buffer;
    };
    for (const [id, source] of [['A', outgoing], ['B', incoming]] as const) {
      const buffer = toBuffer(source.channels);
      await mix.decks[id].load(buffer);
      expect(await mix.decks[id].setParts(buffer, { drums: toBuffer(source.drums), bass: toBuffer(source.bass) })).toBe(true);
    }
    mix.decks.A.setKeyLock(true);
    mix.decks.A.seek(from);
    mix.decks.A.play(0);
    const run = (plan: SplitPlan) => {
      const runner = new TransitionRunner(
        ctx,
        mix.graph,
        { id: 'A', player: mix.decks.A, clock: trackClock(outgoing.analysis) },
        { id: 'B', player: mix.decks.B, clock: trackClock(incoming.analysis) },
        plan,
      );
      runner.start();
      return runner;
    };
    /** Renders the mix; then the level of a part (dB) between two bars of the overlap, both decks at about 124 BPM. */
    const render = async (runner: TransitionRunner, plan: SplitPlan) => {
      const out = await renderWithRunner(ctx, runner, [mix.decks.A, mix.decks.B]);
      const time = (bar: number) => runner.outgoingBeatTime((plan.outgoingStartBar + bar) * 4) ?? runner.overlapEnd + ((bar - plan.overlapBars) * 240) / 124;
      return (channel: number, start: number, end: number, band = (samples: Float32Array) => samples) => {
        const samples = band(out.getChannelData(channel)).slice(Math.round(time(start) * SAMPLE_RATE), Math.round(time(end) * SAMPLE_RATE));
        return 10 * Math.log10(samples.reduce((s, v) => s + v * v, 0) / samples.length + 1e-12);
      };
    };
    return { graph: mix.graph, run, render };
  }
  const lows = (samples: Float32Array) => filtfilt(samples, BUTTERWORTH4_Q.map((q) => lowpass(120, SAMPLE_RATE, q)));
  const wholeAgain = (deck: MixGraph['decks']['A']) => {
    for (const { eq, fader } of Object.values(deck.parts)) for (const node of [fader, ...Object.values(eq)]) expect(node.gain.value).toBeCloseTo(1, 2);
  };

  it('swaps the basslines on the planned bar and keeps the outgoing kick until its own', async () => {
    const outgoing = song(124, [{ bars: 40, ...drums, chords: true, bass: true }]);
    const incoming = song(124, [{ bars: 16, kick: true, hats: true }, { bars: 24, ...drums, chords: true, bass: true }]);
    const { graph, run, render } = await setUp(outgoing, incoming, 30, 70);
    const planned = planTransition({
      outgoing: { analysis: outgoing.analysis, trackTime: 30, rate: 1, semitones: 0 },
      incoming: { analysis: incoming.analysis },
    });
    const plan = swapBasslineOnly(planned, outgoing.analysis);
    const [swap, kick] = [plan.bassSwapBar, plan.kickSwapBar!];
    expect(kick).toBeGreaterThanOrEqual(swap + 2);

    const runner = run(plan);
    const time = (bar: number) => runner.outgoingBeatTime((plan.outgoingStartBar + bar) * 4)!;
    // One LOW knob per deck: it follows the bassline.
    expect(runner.laneValues(time(swap + 1))).toMatchObject({ outgoing: { low: -Infinity }, incoming: { low: expect.any(Number) } });
    expect(runner.laneValues(time(swap + 1)).incoming.low).toBeGreaterThan(-3);
    expect(runner.laneValues(time(swap + 1)).incoming).not.toHaveProperty('bass');

    const level = await render(runner, plan);
    const playing = (from: number, to: number) => [level(0, from, to, lows), level(3, from, to, lows), level(1, from, to), level(4, from, to)].map((db) => db > -45);
    //                                  kick A, kick B, bass A, bass B
    expect(playing(swap - 2, swap - 0.25)).toEqual([true, false, true, false]);
    expect(playing(swap, kick - 0.25)).toEqual([true, false, false, true]);
    expect(playing(kick, plan.overlapBars)).toEqual([false, true, false, true]);
    // The kick doesn't so much as dip when the basslines swap.
    expect(Math.abs(level(0, swap, swap + 1, lows) - level(0, swap - 1, swap, lows))).toBeLessThan(0.5);
    // The deck that left is whole again for its next track.
    wholeAgain(graph.decks.A);
  }, 180000);

  describe('with only the drums of both', async () => {
    const outgoing = song(124, [{ bars: 40, ...drums, chords: true, bass: true }]);
    const incoming = song(122, [{ bars: 4, ...drums }, { bars: 28, ...drums, chords: true, bass: true }]);
    const clocks = [outgoing, incoming].map(({ analysis }) => trackClock(analysis));
    const levels = await Promise.all([outgoing, incoming].map(({ channels, ...parts }) => {
      const samples = (c: Float32Array[]) => ({ sampleRate: SAMPLE_RATE, length: c[0].length, numberOfChannels: 2, getChannelData: (i: number) => c[i] as Float32Array<ArrayBuffer> });
      return measureLevels(samples(channels), { drums: samples(parts.drums), bass: samples(parts.bass) }, []);
    }));
    const from = clocks[0].timeOf(4 * 20);
    const planned = planTransition({
      outgoing: { analysis: outgoing.analysis, trackTime: from, rate: 1, semitones: 0 },
      incoming: { analysis: incoming.analysis },
    });
    const bridge = (style: BridgeStyle) =>
      bridgePlan(planned, { analysis: outgoing.analysis, levels: levels[0] }, { analysis: incoming.analysis, levels: levels[1] }, { style, timing: 'end', earliestBar: 21 + planned.tempo.outgoingRampBars })!;

    it.each(['break', 'drums'] as const)('%s: one song stops before the other starts', async (style) => {
      const plan = bridge(style);
      expect(plan.bridge).toBe(style);
      const { graph, run, render } = await setUp(outgoing, incoming, from, 60);
      const runner = run(plan);
      expect(runner.lockAbandoned).toBe(false);
      const level = await render(runner, plan);
      const [, bassA, musicA, drumsB, bassB, musicB] = [0, 1, 2, 3, 4, 5];
      const change = plan.overlapBars;
      const musicEnds = style === 'break' ? 0 : change;
      // Its music plays to the end of its phrase, bar by bar, and is gone.
      for (let bar = musicEnds - 3; bar < musicEnds - 1; bar++) expect(level(musicA, bar, bar + 0.9)).toBeGreaterThan(-45);
      for (let bar = musicEnds; bar < change; bar++) expect(level(musicA, bar + 0.1, bar + 1)).toBeLessThan(-70);
      // The new drums loop from the start; its music waits, then starts with its own first bar after them.
      for (let bar = 0; bar < change; bar++) expect([level(drumsB, bar, bar + 1) > -45, level(musicB, bar, bar + 0.9) > -70]).toEqual([true, false]);
      const first = change + 4 - plan.incomingStartBar;
      expect(level(musicB, first + 0.1, first + 1)).toBeGreaterThan(-45);
      // One bassline at a time.
      const swap = plan.bassSwapBar;
      expect([level(bassA, swap - 1, swap - 0.2) > -45, level(bassB, swap - 1, swap - 0.2) > -70]).toEqual([true, false]);
      expect(level(bassA, swap + 0.1, swap + 1)).toBeLessThan(-70);
      wholeAgain(graph.decks.A);
    }, 180000);
  });
});
