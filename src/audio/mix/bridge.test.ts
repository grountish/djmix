import { describe, expect, it } from 'vitest';
import type { AudioAnalysis } from '../analysis/types';
import { type BridgeOptions, bridgePlan, songsClash, type SplitTrack } from './bridge';
import { loopedTrackBar } from './mixPoints';
import type { TransitionPlan } from './planner';
import type { PartLane, SplitPlan } from './splitPlan';
import { blendTemplate, laneValueAt } from './templates';
import { ATTACK_RATE, LEVEL_RATE } from './trackLevels';

const OFF = -80;
interface Bar { drums?: number; bass?: number; music?: number; voice?: number }

/** A track at 120 BPM (2 s a bar, bar 0 at 0 s) from what each of its bars holds; its drums hit `late` ms after the beat. */
function song(bars: Bar[], { late = 0, grid = 0 } = {}): SplitTrack {
  const part = (name: keyof Bar) => Float32Array.from({ length: bars.length * 2 * LEVEL_RATE }, (_, i) => 10 ** ((bars[Math.floor(i / (2 * LEVEL_RATE))][name] ?? OFF) / 10));
  const hits = Float32Array.from({ length: bars.length * 2 * ATTACK_RATE }, (_, i) => ((i - late + ATTACK_RATE) % (ATTACK_RATE / 2) === 0 ? 1 : 0));
  const lowDb = bars.map(() => -12);
  return {
    analysis: {
      bpm: 120, firstBeatTime: 0, tempo: { isConstant: true, residualMs: 0 },
      phrases: [{ startBar: grid, bars: bars.length - grid, label: 'drop', hasKick: true, hasBass: true, energyDb: -10 }],
      bars: { lowDb, midDb: lowDb, highDb: lowDb, bassDb: lowDb },
    } as unknown as AudioAnalysis,
    levels: { drums: part('drums'), bass: part('bass'), music: part('music'), voice: part('voice'), attacks: [hits, hits] },
  };
}
const repeat = (count: number, bar: Bar) => Array.from({ length: count }, () => bar);
const BEAT = { drums: -16, bass: -16 };
const SUNG = { ...BEAT, music: -14, voice: -16 };

/** Sings a phrase and rests for one, in turn, from bar 4 on; fades out over the last 4 bars. */
const OUTGOING = song([
  ...repeat(4, BEAT),
  ...Array.from({ length: 6 }, () => [...repeat(8, SUNG), ...repeat(8, { ...BEAT, music: -20 })]).flat(),
  ...[-6, -12, -20, -40].map((fade) => ({ drums: -16 + fade, bass: -16 + fade, music: -14 + fade, voice: -16 + fade })),
]);
/** Eight bars of drums, then all of it. */
const INCOMING = song([...repeat(8, { drums: -16 }), ...repeat(72, SUNG)]);

const blend = (extra: Partial<TransitionPlan> = {}) =>
  ({
    kind: 'blend', overlapBars: 16, bassSwapBar: 8, outgoingStartBar: 84, outgoingRampStartBar: 80, incomingStartBar: 8, incomingSemitones: 1,
    tempo: { meetBpm: 121, outgoingRate: 1, outgoingRampBars: 4, incomingRate: 1, incomingFinalRate: 1, incomingRampBars: 4 },
    harmonic: { score: 0.2, outgoingKey: '8A', incomingKey: '2B' }, lanes: blendTemplate(16, 8), warnings: ['Keys clash (8A → 2B)', "Incoming track's tempo drifts"], ...extra,
  }) as TransitionPlan;
const atEnd: BridgeOptions = { style: 'break', timing: 'end', earliestBar: 20 };

/** What is heard of a part of a track on a bar of the bridge: its own lane times its deck's fader. */
function heard(plan: SplitPlan, target: PartLane['target'], part: PartLane['part'], bar: number): number {
  const own = plan.partLanes!.find((lane) => lane.target === target && lane.part === part && lane.control === 'fader');
  const deck = plan.lanes.find((lane) => lane.target === target && lane.control === 'fader');
  return (own ? laneValueAt(own, bar) : 1) * (deck ? laneValueAt(deck, bar) : 1);
}
const lows = (plan: SplitPlan, target: PartLane['target'], bar: number) => laneValueAt(plan.partLanes!.find((lane) => lane.target === target && lane.part === 'drums' && lane.control === 'low')!, bar);

describe('songsClash', () => {
  it('says so when both songs sing or play over each other for bars', () => {
    expect(songsClash(blend(), OUTGOING, INCOMING)).toBe(true);
  });

  it('leaves blends alone in which one track is only drums and bass, or whose voices barely touch', () => {
    const outro = song([...repeat(80, SUNG), ...repeat(20, BEAT)]);
    expect(songsClash(blend(), outro, INCOMING)).toBe(false);
    const lateSinger = song([...repeat(8, BEAT), ...repeat(15, BEAT), ...repeat(40, SUNG)]);
    expect(songsClash(blend(), OUTGOING, lateSinger)).toBe(false);
    expect(songsClash(blend({ overlapBars: 32, outgoingStartBar: 60 }), OUTGOING, lateSinger)).toBe(true);
  });
});

describe('a drum break', () => {
  const plan = bridgePlan(blend(), OUTGOING, INCOMING, atEnd)!;

  it('starts on the last phrase line before the fade-out, on a loop of the drums before it', () => {
    expect(plan).toMatchObject({ kind: 'blend', bridge: 'break', outgoingStartBar: 100, overlapBars: 8, outgoingLoop: { startBar: 92, bars: 8 } });
    expect(plan).toMatchObject({ incomingStartBar: 8, incomingLoop: { startBar: 8, bars: 4, repeats: 2 }, outgoingRampStartBar: 96 });
    // When the bridge is over the incoming song starts on the bar whose drums were looped.
    expect([15, 16, 19, 20].map((bar) => loopedTrackBar(plan.incomingLoop, bar))).toEqual([11, 8, 11, 12]);
  });

  it('never has two songs in it, nor two basslines, nor two kicks', () => {
    for (let bar = 0; bar < 8; bar += 0.25) {
      expect(heard(plan, 'outgoing', 'music', bar)).toBeCloseTo(0);
      if (bar < 7.9) expect(heard(plan, 'incoming', 'music', bar)).toBe(0);
      expect(Math.min(heard(plan, 'outgoing', 'bass', bar), heard(plan, 'incoming', 'bass', bar))).toBeLessThan(0.01);
      expect(Math.min(lows(plan, 'outgoing', bar), lows(plan, 'incoming', bar))).toBeLessThan(-40);
      // …but drums and a bassline throughout.
      expect(Math.max(heard(plan, 'outgoing', 'drums', bar), heard(plan, 'incoming', 'drums', bar))).toBeGreaterThan(0.99);
      if (bar !== 4) expect(Math.max(heard(plan, 'outgoing', 'bass', bar), heard(plan, 'incoming', 'bass', bar))).toBeGreaterThan(0.99);
    }
    expect([heard(plan, 'outgoing', 'music', -0.1), heard(plan, 'incoming', 'music', 8), heard(plan, 'outgoing', 'drums', 7.6)]).toEqual([1, 1, 0]);
  });

  it('needs no key change and warns of no key clash', () => {
    expect(plan.incomingSemitones).toBe(0);
    expect(plan.warnings).toEqual(["Incoming track's tempo drifts"]);
  });
});

describe('drums first', () => {
  const plan = bridgePlan(blend(), OUTGOING, INCOMING, { ...atEnd, style: 'drums' })!;

  it('ends where a drum break would start, and nothing loops but the new drums', () => {
    expect(plan).toMatchObject({ bridge: 'drums', outgoingStartBar: 92, overlapBars: 8, incomingStartBar: 8, bassSwapBar: 8, kickSwapBar: 4, echoOutBar: 8 });
    expect(plan.outgoingLoop).toBeUndefined();
  });

  it('hands over from one song to the other on one beat', () => {
    for (const bar of [0, 2, 4, 6, 7.9]) {
      expect([heard(plan, 'outgoing', 'music', bar), heard(plan, 'outgoing', 'bass', bar)]).toEqual([1, 1]);
      expect([heard(plan, 'incoming', 'music', bar), heard(plan, 'incoming', 'bass', bar)]).toEqual([0, 0]);
    }
    expect([heard(plan, 'outgoing', 'music', 8), heard(plan, 'incoming', 'music', 8), heard(plan, 'incoming', 'bass', 8)]).toEqual([0, 1, 1]);
    // One kick at a time.
    expect([lows(plan, 'outgoing', 3.8), lows(plan, 'incoming', 3.8), lows(plan, 'outgoing', 4), lows(plan, 'incoming', 4)]).toEqual([0, -Infinity, -Infinity, 0]);
  });
});

describe('where a bridge goes', () => {
  const start = (options: Partial<BridgeOptions>, outgoing = OUTGOING) => bridgePlan(blend(), outgoing, INCOMING, { ...atEnd, ...options })?.outgoingStartBar;

  it('follows the phrases that are heard, not a grid that is a bar off', () => {
    const off = song(Array.from({ length: 104 }, (_, bar) => (bar < 100 ? (bar >= 4 && (bar - 4) % 16 < 8 ? SUNG : { ...BEAT, music: -20 }) : { drums: -50 })), { grid: 3 });
    expect(start({}, off)).toBe(100);
  });

  it('takes the next phrase for Mix now, and does its tempo change on the way', () => {
    expect(start({ timing: 'now', earliestBar: 33.4 })).toBe(36);
    expect(start({ timing: 'now', earliestBar: 33.4, style: 'drums' })).toBe(36);
    const plan = bridgePlan(blend(), OUTGOING, INCOMING, { style: 'break', timing: 'now', earliestBar: 34.1 })!;
    expect([plan.outgoingRampStartBar, plan.tempo.outgoingRampBars]).toEqual([34.25, 4]);
  });

  it('goes to the phrase line nearest to where the user wants it', () => {
    expect(start({ startBar: 77 })).toBe(76);
    expect(start({ startBar: 66, style: 'drums' })).toBe(68);
  });

  it('starts the incoming track right before its music, on a line with drums', () => {
    const entry = (bars: Bar[]) => bridgePlan(blend(), OUTGOING, song(bars), atEnd)?.incomingStartBar;
    expect(entry([...repeat(16, { drums: -16 }), ...repeat(60, SUNG)])).toBe(16);
    // Its music starts over softer drums: the full ones before that make the better loop.
    expect(entry([...repeat(16, { drums: -16 }), ...repeat(8, { drums: -22, music: -14 }), ...repeat(60, SUNG)])).toBe(8);
    // A piano, then the band.
    expect(entry([...repeat(8, { music: -14 }), ...repeat(60, SUNG)])).toBe(8);
    // Forty bars of drums are an intro to blend.
    expect(entry([...repeat(40, { drums: -16 }), ...repeat(60, SUNG)])).toBeUndefined();
  });

  it('takes the other style where the chosen one has no drums to loop yet', () => {
    // Mix now in the first seconds: the drums set in on bar 7, so there is nothing to loop before bar 11.
    const early = song([...repeat(7, { music: -14 }), ...repeat(90, SUNG)], { grid: 7 });
    const plan = (earliestBar: number) => bridgePlan(blend(), early, INCOMING, { style: 'break', timing: 'now', earliestBar })!;
    expect([plan(2).bridge, plan(2).outgoingStartBar]).toEqual(['drums', 7]);
    expect([plan(12).bridge, plan(12).outgoingStartBar]).toEqual(['break', 15]);
  });

  it('is nowhere when neither track has drums, or they are too far apart to blend', () => {
    const tune = song(repeat(100, { music: -14, voice: -16 }));
    for (const style of ['break', 'drums'] as const) expect(bridgePlan(blend(), tune, tune, { ...atEnd, style })).toBeNull();
    expect(bridgePlan(blend({ kind: 'cut', overlapBars: 0 }), OUTGOING, INCOMING, atEnd)).toBeNull();
  });
});

describe('drums from an earlier part', () => {
  /** The outgoing bars heard on each bar of the bridge, and how much of their music. */
  const lent = (plan: SplitPlan) => Array.from({ length: 8 }, (_, bar) => loopedTrackBar(plan.outgoingLoop, plan.outgoingStartBar + bar));
  const silentMusic = (plan: SplitPlan) => [0, 2, 4, 6, 7.9].every((bar) => heard(plan, 'outgoing', 'music', bar) < 0.001);

  it('carry a Mix now while the track fades out, whichever style was chosen', () => {
    for (const style of ['break', 'drums'] as const) {
      const plan = bridgePlan(blend(), OUTGOING, INCOMING, { style, timing: 'now', earliestBar: 101.2 })!;
      expect(plan).toMatchObject({ bridge: 'break', outgoingStartBar: 102, incomingStartBar: 8 });
      expect(lent(plan)).toEqual([92, 93, 94, 95, 96, 97, 98, 99]);
      expect(silentMusic(plan)).toBe(true);
    }
  });

  it('carry the end of a track whose drums rest, from a phrase line', () => {
    const quiet = song([...repeat(32, SUNG), ...repeat(68, { music: -14, voice: -16 })]);
    const plan = bridgePlan(blend(), quiet, INCOMING, { ...atEnd, earliestBar: 42, timing: 'now' })!;
    expect([plan.outgoingStartBar % 4, plan.outgoingStartBar >= 42, plan.outgoingStartBar < 50]).toEqual([0, true, true]);
    expect(lent(plan)).toEqual([24, 25, 26, 27, 28, 29, 30, 31]);
    expect(silentMusic(plan)).toBe(true);
  });

  it('are half a phrase where the track has had no more, for an incoming track that has its own', () => {
    const brief = song([...repeat(8, { music: -14 }), ...repeat(4, SUNG), ...repeat(40, { music: -14, voice: -16 }), ...repeat(40, SUNG)]);
    const now: BridgeOptions = { style: 'break', timing: 'now', earliestBar: 24 };
    expect(lent(bridgePlan(blend(), brief, INCOMING, now)!).slice(0, 4)).toEqual([8, 9, 10, 11]);
    expect(bridgePlan(blend({ incomingStartBar: 0 }), brief, song(repeat(60, { music: -14 })), now)).toBeNull();
  });

  it('run under an incoming track without drums, which plays from its first note', () => {
    const tune = song([...repeat(60, { bass: -16, music: -14, voice: -16 })]);
    const plan = bridgePlan(blend(), OUTGOING, tune, atEnd)!;
    expect(plan).toMatchObject({ bridge: 'break', outgoingStartBar: 100, incomingStartBar: 0, bassSwapBar: 0 });
    expect(plan.incomingLoop).toBeUndefined();
    for (const bar of [0, 2, 4, 6, 7.9]) {
      expect([heard(plan, 'incoming', 'music', bar), heard(plan, 'incoming', 'bass', bar)]).toEqual([1, 1]);
      expect(heard(plan, 'outgoing', 'bass', bar)).toBeLessThan(0.001);
    }
    expect(silentMusic(plan)).toBe(true);
    expect([0, 4, 7.6].map((bar) => heard(plan, 'outgoing', 'drums', bar))).toEqual([1, 1, 0]);
    expect(lows(plan, 'outgoing', 7)).toBe(0);
  });

  it('give way to the incoming ones where the outgoing track has had none yet', () => {
    const late = song([...repeat(40, { music: -14, voice: -16 }), ...repeat(60, SUNG)]);
    const plan = bridgePlan(blend(), late, INCOMING, { style: 'break', timing: 'now', earliestBar: 10 })!;
    expect(plan).toMatchObject({ bridge: 'drums', incomingStartBar: 8 });
    expect(plan.outgoingStartBar).toBeGreaterThanOrEqual(10);
    expect(plan.outgoingLoop).toBeUndefined();
  });
});

describe('drums off their grid', () => {
  it('are brought together', () => {
    const late = song([...repeat(8, { drums: -16 }), ...repeat(72, SUNG)], { late: 12 });
    const ms = (from: SplitTrack, to: SplitTrack) => bridgePlan(blend(), from, to, atEnd)!.incomingLagBeats! * 500;
    expect(Math.abs(ms(OUTGOING, late) - 12)).toBeLessThan(1.5);
    expect(Math.abs(ms(OUTGOING, INCOMING))).toBeLessThan(1.5);
    // From the first bar of the file too: the deck starts a little later (see DeckPlayer.seek).
    const lateOut = song([...repeat(4, BEAT), ...repeat(100, SUNG)], { late: 12 });
    expect(Math.abs(ms(lateOut, INCOMING) + 12)).toBeLessThan(1.5);
    expect(Math.abs(ms(lateOut, song(repeat(80, SUNG))) + 12)).toBeLessThan(1.5);
  });
});
