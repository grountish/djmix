import { describe, expect, it } from 'vitest';
import type { AudioAnalysis, Phrase } from '../analysis/types';
import { barsWithBass, measureBassline, swapBasslineOnly } from './bassSwap';
import type { TransitionPlan } from './planner';
import { blendTemplate, KILL, type Lane, laneValueAt } from './templates';

const phrase = (startBar: number, bars: number, hasKick = true): Phrase =>
  ({ startBar, bars, label: 'drop', hasKick, hasBass: true, energyDb: -10 });

/** 64 bars of kick and bass, unless told otherwise. */
function analysis(phrases: Phrase[] = [phrase(0, 64)], lowDb: number[] = Array(64).fill(-12)): AudioAnalysis {
  return { phrases, bars: { lowDb, midDb: lowDb, highDb: lowDb, bassDb: lowDb } } as AudioAnalysis;
}

function blend(overlapBars: number, bassSwapBar: number, extra: Partial<TransitionPlan> = {}): TransitionPlan {
  return { kind: 'blend', overlapBars, bassSwapBar, outgoingStartBar: 16, lanes: blendTemplate(overlapBars, bassSwapBar), ...extra } as TransitionPlan;
}

const lane = (lanes: Lane[], target: Lane['target'], control: Lane['control']) =>
  lanes.find((l) => l.target === target && l.control === control)!;

describe('swapBasslineOnly', () => {
  it('swaps the basslines as planned and the kicks half-way to the end', () => {
    const plan = blend(32, 16);
    const split = swapBasslineOnly(plan, analysis());
    expect(split.kickSwapBar).toBe(24);
    for (const target of ['outgoing', 'incoming'] as const) {
      const [kick, bass, before] = [lane(split.lanes, target, 'low'), lane(split.bassLanes!, target, 'low'), lane(plan.lanes, target, 'low')];
      for (const bar of [0, 8, 15.9, 16, 20, 23.9, 24, 28, 32]) {
        expect(laneValueAt(bass, bar)).toBe(laneValueAt(before, bar));
        if (bar >= 24) expect(laneValueAt(kick, bar)).toBe(laneValueAt(before, bar));
      }
    }
    // Between the two swaps: the outgoing kick under the incoming bassline.
    expect(laneValueAt(lane(split.lanes, 'outgoing', 'low'), 20)).toBe(0);
    expect(laneValueAt(lane(split.lanes, 'incoming', 'low'), 20)).toBe(KILL);
    // Nothing else moves, and the plan it came from is untouched.
    expect(split.lanes.filter((l) => l.control !== 'low')).toEqual(plan.lanes.filter((l) => l.control !== 'low'));
    expect(plan).toEqual(blend(32, 16));
  });

  it('keeps the kick only as long as the outgoing track has one', () => {
    const swapBar = 32; // of the track: the blend starts on its bar 16
    expect(swapBasslineOnly(blend(32, 16), analysis([phrase(0, swapBar + 5), phrase(swapBar + 5, 27, false)])).kickSwapBar).toBe(20);
    // A phrase said to have a kick, with its lows gone.
    const quiet = Array.from({ length: 64 }, (_, bar) => (bar < swapBar ? -12 : -40));
    expect(swapBasslineOnly(blend(32, 16), analysis([phrase(0, 64)], quiet)).kickSwapBar).toBe(16);
    expect(swapBasslineOnly(blend(32, 16), analysis([phrase(0, swapBar), phrase(swapBar, 32, false)])).kickSwapBar).toBe(16);
  });

  it('hands the kick over on an even bar', () => {
    for (const [overlap, swap, kick] of [[8, 4, 6], [8, 2, 4], [16, 8, 12], [18, 4, 8]]) {
      expect(swapBasslineOnly(blend(overlap, swap), analysis()).kickSwapBar).toBe(kick);
    }
    expect(swapBasslineOnly(blend(8, 6), analysis()).kickSwapBar).toBe(6);
  });

  it('keeps the outgoing bassline until the incoming one starts', () => {
    // Blend bar = incoming bar + 0: a bassline from its bar 21 on, after a lone note in bar 18.
    const from = (bar: number) => Array.from({ length: 64 }, (_, i) => i === 18 || i >= bar);
    const plan = blend(32, 16, { incomingStartBar: 0 });
    const split = swapBasslineOnly(plan, analysis(), from(21));
    expect([split.bassSwapBar, split.kickSwapBar]).toEqual([21, 24]);
    const [out, inc] = split.bassLanes!;
    expect([laneValueAt(out, 20.5), laneValueAt(inc, 20.5)]).toEqual([0, KILL]);
    expect(laneValueAt(out, 21)).toBe(KILL);
    expect(laneValueAt(inc, 21)).toBe(laneValueAt(lane(plan.lanes, 'incoming', 'low'), 21));
    // One that starts too late, or never, doesn't hold the old one past its fade.
    expect(swapBasslineOnly(plan, analysis(), from(40)).bassSwapBar).toBe(24);
    expect(swapBasslineOnly(plan, analysis(), from(10)).bassSwapBar).toBe(16);
  });

  it('follows the outgoing track round its loop', () => {
    // The blend runs past the track's end by repeating bars 24–32, which have a kick.
    const plan = blend(32, 16, { outgoingLoop: { startBar: 24, bars: 8 } as TransitionPlan['outgoingLoop'] });
    expect(swapBasslineOnly(plan, analysis([phrase(0, 32), phrase(32, 32, false)])).kickSwapBar).toBe(24);
  });

  it('leaves cuts and very short blends alone, and lets thinned-out drums go on the swap', () => {
    for (const plan of [blend(4, 2), { ...blend(16, 8), kind: 'cut' as const }]) expect(swapBasslineOnly(plan, analysis())).toBe(plan);
    const plan = blend(16, 8);
    const thin = { ...plan, lanes: plan.lanes.map((l) => (l.target === 'outgoing' && l.control === 'mid' ? { ...l, points: [{ bar: 8, value: 0 }, { bar: 9, value: -24 }] } : l)) };
    expect(swapBasslineOnly(thin, analysis()).kickSwapBar).toBe(8);
  });
});

describe('barsWithBass', () => {
  it('finds the bars a bassline plays in from its audio', () => {
    // 120 BPM: a bar lasts 2 s, the first one starts at 1 s. Bass in bars 4–7 and, softer, in 10.
    const track = { ...analysis([phrase(0, 12)], Array(12).fill(-12)), bpm: 120, firstBeatTime: 1, tempo: { isConstant: true, residualMs: 0 } } as AudioAnalysis;
    const sampleRate = 8000;
    const samples = Float32Array.from({ length: 26 * sampleRate }, (_, i) => {
      const bar = Math.floor((i / sampleRate - 1) / 2);
      return (bar >= 4 && bar < 8 ? 0.3 : bar === 10 ? 0.12 : 0.001) * Math.sin(i / 20);
    });
    const audio = (gain: number) => ({ sampleRate, length: samples.length, numberOfChannels: 1, getChannelData: () => samples.map((v) => v * gain) });
    expect(barsWithBass(measureBassline(audio(1)), track).flatMap((plays, bar) => (plays ? [bar] : []))).toEqual([4, 5, 6, 7, 10]);
    expect(barsWithBass(measureBassline(audio(0.001)), track)).not.toContain(true);
  });
});
