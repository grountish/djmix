import { describe, expect, it } from 'vitest';
import type { AudioAnalysis } from '../analysis/types';
import { ATTACK_RATE, barLevels, levelBetween, loudLevel, measureLevels } from './trackLevels';

const RATE = 8000;
const audio = (sample: (time: number) => number, seconds = 8) => {
  const samples = Float32Array.from({ length: seconds * RATE }, (_, i) => sample(i / RATE));
  return { sampleRate: RATE, length: samples.length, numberOfChannels: 1, getChannelData: () => samples };
};

describe('measureLevels', () => {
  it('tells the parts of a track apart, the music being what is left', async () => {
    const tone = (hz: number, gain: number, from: number, to: number) => (t: number) => (t >= from && t < to ? gain * Math.sin(2 * Math.PI * hz * t) : 0);
    const [drums, bass, music] = [tone(1000, 0.2, 0, 8), tone(60, 0.4, 2, 6), tone(440, 0.1, 4, 8)];
    const levels = await measureLevels(audio((t) => drums(t) + bass(t) + music(t)), { drums: audio(drums), bass: audio(bass) }, [-20, -100]);
    // 120 BPM, bar 0 at 0 s: four bars of 2 s. A sine is 3 dB under its peak.
    const analysis = { bpm: 120, firstBeatTime: 0, tempo: { isConstant: true, residualMs: 0 }, bars: { lowDb: [0, 0, 0, 0] } } as unknown as AudioAnalysis;
    const near = (levels: number[], expected: number[]) => levels.forEach((level, i) => expect(Math.abs(Math.max(level, -60) - expected[i])).toBeLessThan(0.2));
    near(barLevels(analysis, levels.drums), [-17, -17, -17, -17]);
    near(barLevels(analysis, levels.bass), [-60, -11, -11, -60]);
    near(barLevels(analysis, levels.music), [-60, -60, -23, -23]);
    near([levelBetween(5, 5.5, levels.drums, levels.bass, levels.music)], [-9.8]);
    expect([...levels.voice].map((power) => Math.round(10 * Math.log10(power)))).toEqual([-20, -100]);
    expect(loudLevel([-30, -10, -12, -11])).toBe(-10);
  });

  it('finds when the drums hit', async () => {
    const click = (t: number) => (t % 0.5 >= 0.1 && t % 0.5 < 0.15 ? Math.sin(2 * Math.PI * 200 * (t % 0.5)) * Math.exp(-(t % 0.5 - 0.1) * 60) : 0);
    const { attacks } = await measureLevels(audio(click), { drums: audio(click), bass: audio(() => 0) }, []);
    for (const kind of attacks) {
      const second = kind.subarray(ATTACK_RATE, ATTACK_RATE * 1.5);
      expect(Math.abs(second.indexOf(Math.max(...second)) - 101)).toBeLessThan(3);
    }
  });
});
