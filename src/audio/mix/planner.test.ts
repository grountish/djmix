import { describe, expect, it } from 'vitest';
import type { AudioAnalysis, Phrase, PhraseLabel } from '../analysis/types';
import { planTransition } from './planner';

type Section = [PhraseLabel, number, { kick?: boolean; bass?: boolean }?];

/** A constant-tempo track with its first downbeat at 0 and flat levels. */
function analysis(bpm: number, sections: Section[]): AudioAnalysis {
  let startBar = 0;
  const phrases = sections.map(([label, bars, flags]): Phrase => {
    const phrase = { startBar, bars, label, hasKick: flags?.kick ?? true, hasBass: flags?.bass ?? label === 'drop', energyDb: -10 };
    startBar += bars;
    return phrase;
  });
  const flat = (db: number) => new Array<number>(startBar).fill(db);
  return {
    analyzerVersion: 0,
    bpm,
    bpmConfidence: 1,
    firstBeatTime: 0,
    downbeatConfidence: 1,
    tempo: { isConstant: true, stability: 1 },
    bars: { lowDb: flat(-12), midDb: flat(-18), highDb: flat(-24), bassDb: flat(-14) },
    phrases,
    loudness: { integratedLufs: -14, truePeakDb: -1 },
    key: { tonic: 9, mode: 'minor', camelot: '8A', confidence: 1, source: 'tag' },
  } as unknown as AudioAnalysis;
}

const OUT = analysis(120, [['intro', 16], ['drop', 64], ['outro', 16]]);
const IN = analysis(132, [['intro', 16], ['drop', 64], ['outro', 16]]);
/** Seconds of a bar at 120 BPM. */
const BAR = 2;

describe('planTransition', () => {
  it('Auto is at the meeting tempo when the overlap starts', () => {
    const plan = planTransition({ outgoing: { analysis: OUT, trackTime: 0, rate: 1, semitones: 0 }, incoming: { analysis: IN } });
    expect(plan.outgoingRampStartBar + plan.tempo.outgoingRampBars).toBe(plan.outgoingStartBar);
  });

  it('Mix now starts on the next phrase line and lets its tempo ramp run on into the blend', () => {
    // Bar 21: the next line is bar 24, 3 bars on; easing 4.9% at 0.5% per bar takes 10.
    const plan = planTransition({
      outgoing: { analysis: OUT, trackTime: 21 * BAR, rate: 1, semitones: 0 },
      incoming: { analysis: IN },
      timing: 'now',
    });
    expect(plan.outgoingStartBar).toBe(24);
    expect(plan.outgoingRampStartBar).toBeGreaterThan(21);
    expect(plan.outgoingRampStartBar).toBeLessThan(22);
    const rampEnd = plan.outgoingRampStartBar + plan.tempo.outgoingRampBars;
    expect(rampEnd).toBeGreaterThan(24);
    expect(rampEnd).toBeLessThanOrEqual(24 + plan.bassSwapBar);
  });

  it.each([30, 16, 8, 4, 2])('Mix now blends with %d s of the track left', (left) => {
    const trackTime = 96 * BAR - left;
    const plan = planTransition({
      outgoing: { analysis: OUT, trackTime, rate: 1, semitones: 0 },
      incoming: { analysis: IN },
      timing: 'now',
    });
    expect(plan.kind).toBe('blend');
    expect(plan.overlapBars).toBeGreaterThanOrEqual(8);
    expect(plan.outgoingStartBar * BAR).toBeGreaterThan(trackTime + 0.5);
    // The track is still running where the blend starts, and where it jumps back.
    expect(plan.outgoingStartBar).toBeLessThanOrEqual(96);
    if (plan.outgoingLoop) expect(plan.outgoingLoop.startBar + plan.outgoingLoop.bars).toBeLessThanOrEqual(96);
  });

  it('Auto switched on with the track nearly over blends as Mix now would; a cut asked for waits for the end', () => {
    const late = { outgoing: { analysis: OUT, trackTime: 90 * BAR, rate: 1, semitones: 0 }, incoming: { analysis: IN } };
    expect(planTransition(late).kind).toBe('blend');

    const capped = { ...late, outgoing: { ...late.outgoing, trackTime: 21 * BAR }, policy: { maxOverlapBars: 0 } };
    const cut = planTransition(capped);
    expect(cut.kind).toBe('cut');
    expect(cut.outgoingStartBar).toBeGreaterThanOrEqual(72);
  });

  it('hands over at once when the track is all but over, never in the past', () => {
    const trackTime = 96 * BAR - 0.3;
    const plan = planTransition({
      outgoing: { analysis: OUT, trackTime, rate: 1, semitones: 0 },
      incoming: { analysis: IN },
      timing: 'now',
    });
    expect(plan.kind).toBe('cut');
    expect(plan.outgoingStartBar * BAR).toBeGreaterThan(trackTime);
    expect(plan.outgoingStartBar * BAR).toBeLessThan(trackTime + 1.5);
  });

  it('Auto switched on with the track nearly over blends like Mix now instead of cutting', () => {
    const plan = planTransition({
      outgoing: { analysis: OUT, trackTime: 91 * BAR, rate: 1, semitones: 0 },
      incoming: { analysis: IN },
      timing: 'end',
    });
    expect(plan.kind).toBe('blend');
  });

  it('meets at the held tempo and leaves the incoming track there', () => {
    const plan = planTransition({
      outgoing: { analysis: OUT, trackTime: 0, rate: 130 / 120, semitones: 0 },
      incoming: { analysis: IN },
      policy: { holdBpm: 130 },
    });
    expect(plan.kind).toBe('blend');
    expect(plan.tempo).toMatchObject({ meetBpm: 130, outgoingRampBars: 0, incomingRampBars: 0 });
    expect(plan.tempo.incomingRate).toBeCloseTo(130 / 132, 12);
    expect(plan.tempo.incomingFinalRate).toBe(plan.tempo.incomingRate);
    expect(plan.warnings).toEqual([]);
  });

  it('blends tracks a held tempo brings together, and says how far they are taken', () => {
    const fast = analysis(150, [['intro', 16], ['drop', 64], ['outro', 16]]);
    const pair = { outgoing: { analysis: OUT, trackTime: 0, rate: 1, semitones: 0 }, incoming: { analysis: fast } };
    expect(planTransition(pair).kind).toBe('cut');
    const held = planTransition({ ...pair, policy: { holdBpm: 130 } });
    expect(held.kind).toBe('blend');
    expect(held.warnings).toEqual(['Incoming track slowed down 13% to hold 130 BPM']);
  });
});
