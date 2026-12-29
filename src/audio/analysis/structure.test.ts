import { describe, expect, it } from 'vitest';
import { choosePhraseLines, classifyBars } from './structure';

/** Changes over `bars` bars: a little everywhere, `peaks` (bar → strength, 1 = the track's strongest) on top. */
function changes(bars: number, peaks: Record<number, number>): number[] {
  return Array.from({ length: bars }, (_, bar) => peaks[bar] ?? 0.01 * (bar % 3));
}

describe('choosePhraseLines', () => {
  it('lays an 8-bar grid through the changes', () => {
    const lines = choosePhraseLines(changes(64, { 16: 1, 32: 1, 48: 0.5 }), 64);
    expect(lines).toEqual([0, 8, 16, 24, 32, 40, 48, 56]);
  });

  it('starts the grid after a lead-in when nearly all changes sit off bar 0', () => {
    const lines = choosePhraseLines(changes(66, { 10: 1, 26: 1, 42: 1 }), 66);
    expect(lines).toEqual([0, 2, 10, 18, 26, 34, 42, 50, 58]);
  });

  it('starts the grid after a 4-bar lead-in', () => {
    const lines = choosePhraseLines(changes(64, { 4: 1, 12: 1, 44: 0.6, 52: 0.2 }), 64);
    expect(lines).toEqual([0, 4, 12, 20, 28, 36, 44, 52, 60]);
  });

  it('counts from bar 0 when only one strong change sits elsewhere', () => {
    // A voice comes in on bar 21; the sections change on the grid from bar 0.
    const lines = choosePhraseLines(changes(64, { 16: 0.5, 21: 1, 32: 0.4, 48: 0.3 }), 64);
    expect(lines.every((bar) => bar % 8 === 0)).toBe(true);
  });

  it('counts from bar 0 when nothing changes at all', () => {
    expect(choosePhraseLines(new Array(20).fill(0), 20)).toEqual([0, 8, 16]);
    expect(choosePhraseLines(new Array(5).fill(0), 5)).toEqual([0]);
  });

  it('moves the grid through a 4-bar break when the changes after it are strong', () => {
    // Sections at 8, 16, 24, then a 4-bar break: 28, 36, 44, 52 on the moved grid.
    const lines = choosePhraseLines(changes(72, { 8: 1, 16: 1, 24: 1, 28: 0.8, 36: 0.8, 44: 0.8, 52: 0.8 }), 72);
    expect(lines).toEqual([0, 8, 16, 24, 28, 36, 44, 52, 60, 68]);
  });

  it('keeps the grid through a weak off-grid change', () => {
    const lines = choosePhraseLines(changes(64, { 8: 1, 16: 1, 24: 1, 30: 0.3, 40: 1 }), 64);
    expect(lines.every((bar) => bar % 8 === 0)).toBe(true);
  });
});

describe('classifyBars', () => {
  /** Low-band hits on the given sixteenths of a bar. */
  const hits = (...steps: number[]) => Float64Array.from({ length: 16 }, (_, step) => (steps.includes(step) ? 1 : 0.05));
  const DRUMS = [hits(0, 7, 10), hits(0, 3, 10)];
  const BASS_ONLY = hits(2, 6, 14);
  const NOTHING = hits();

  /** Bars at one level; `groove` says what is hit, `kickRatio` how much of it sits on the beats. */
  const features = (groove: Float64Array[], kickRatio: number, loud: (bar: number) => boolean = () => true) => ({
    energies: { lowDb: [], midDb: [], highDb: [], bassDb: groove.map(() => -20) },
    totalDb: groove.map((_, bar) => (loud(bar) ? -10 : -20)),
    kick: groove.map(() => 1),
    kickRatio: groove.map(() => kickRatio),
    lowHits: [],
    midHits: [],
    groove,
  });

  it("hears a broken beat by the track's own drum pattern, two bars long if need be", () => {
    const groove = Array.from({ length: 32 }, (_, bar) => (bar < 24 ? DRUMS[bar % 2] : bar < 28 ? BASS_ONLY : NOTHING));
    const kick = classifyBars(features(groove, 2)).map((bar) => bar.kick);
    expect(kick.slice(0, 24).every(Boolean)).toBe(true);
    expect(kick.slice(24).some(Boolean)).toBe(false);
  });

  it('judges a four-on-the-floor track by its kick on the beats alone', () => {
    const groove = Array.from({ length: 32 }, () => hits(0, 4, 8, 12));
    const steady = features(groove, 4);
    // A bar with the same hits but no kick on the beats (a bassline at the kick's pace, say).
    steady.kickRatio[31] = 2;
    const kick = classifyBars(steady).map((bar) => bar.kick);
    expect(kick.slice(0, 31).every(Boolean)).toBe(true);
    expect(kick[31]).toBe(false);
  });
});
