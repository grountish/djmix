import type { AudioAnalysis } from '../analysis/types';
import { trackClock } from './trackClock';

type Samples = Pick<AudioBuffer, 'sampleRate' | 'length' | 'numberOfChannels' | 'getChannelData'>;

/** What is known about a track once it is split: how loud each part is through it. */
export interface TrackLevels {
  /** Mean power per window of 1 / LEVEL_RATE seconds; music = voices and instruments. */
  drums: Float32Array;
  bass: Float32Array;
  music: Float32Array;
  voice: Float32Array;
  /**
   * How hard the drums hit in each window of 1 / ATTACK_RATE seconds, twice: by their snap (the
   * highs) and by their body. A kick may well snap twice, but its body tells which one is the beat.
   */
  attacks: [Float32Array, Float32Array];
}

export const LEVEL_RATE = 20;
export const ATTACK_RATE = 1000;

/** Measures a track from its drums and its bassline; the voices come measured (dB per window). */
export async function measureLevels(track: Samples, parts: { drums: Samples; bass: Samples }, voiceDb: readonly number[]): Promise<TrackLevels> {
  const { sampleRate, length, numberOfChannels } = track;
  const size = sampleRate / LEVEL_RATE;
  const count = Math.ceil(length / size);
  const [drums, bass, music] = [new Float32Array(count), new Float32Array(count), new Float32Array(count)];
  const [snap, body] = [0, 1].map(() => new Float32Array(Math.ceil((length * ATTACK_RATE) / sampleRate)));
  for (let c = 0; c < numberOfChannels; c++) {
    const [whole, d, b] = [track, parts.drums, parts.bass].map((audio) => audio.getChannelData(Math.min(c, audio.numberOfChannels - 1)));
    const end = Math.min(length, d.length, b.length);
    let before = 0;
    for (let i = 0; i < end; i++) {
      const at = Math.floor(i / size);
      const rest = whole[i] - d[i] - b[i];
      drums[at] += d[i] * d[i];
      bass[at] += b[i] * b[i];
      music[at] += rest * rest;
      // The step from sample to sample is mostly highs.
      const step = d[i] - before;
      before = d[i];
      const moment = Math.floor((i * ATTACK_RATE) / sampleRate);
      snap[moment] += step * step;
      body[moment] += d[i] * d[i];
    }
    // A tenth of a second of work each: the mix's own timers get their turn in between.
    await new Promise((resolve) => setTimeout(resolve));
  }
  for (const power of [drums, bass, music]) power.forEach((sum, i) => (power[i] = sum / (size * numberOfChannels)));
  return { drums, bass, music, voice: Float32Array.from(voiceDb, (db) => 10 ** (db / 10)), attacks: [rises(snap), rises(body)] };
}

/** By how much each window is louder than the last few before it. */
function rises(power: Float32Array): Float32Array {
  const level = power.map(Math.sqrt);
  return level.map((v, i) => Math.max(0, v - Math.max(level[i - 1] ?? 0, level[i - 2] ?? 0, level[i - 3] ?? 0)));
}

/** Level per bar of the track (dB), from one of its parts or several together. */
export function barLevels(analysis: AudioAnalysis, ...parts: Float32Array[]): number[] {
  const clock = trackClock(analysis);
  return analysis.bars.lowDb.map((_, bar) => levelBetween(clock.timeOf(bar * 4), clock.timeOf(bar * 4 + 4), ...parts));
}

/** Level (dB) from `from` to `to` seconds of the track. */
export function levelBetween(from: number, to: number, ...parts: Float32Array[]): number {
  const [a, b] = [from, to].map((time) => Math.max(0, Math.round(time * LEVEL_RATE)));
  const power = parts.reduce((sum, part) => sum + part.subarray(a, b).reduce((s, v) => s + v, 0), 0);
  return 10 * Math.log10(power / Math.max(1, b - a) + 1e-12);
}

/** The level a track's louder bars have: the loudest quarter of them is above it. */
export function loudLevel(levels: readonly number[]): number {
  return [...levels].sort((a, b) => a - b)[Math.floor(levels.length * 0.75)] ?? -Infinity;
}
