import { describe, expect, it } from 'vitest';
import { analyzeAudio } from './analyzeAudio';
import { synthesizeTrack } from './syntheticTrack';
import { computeSpectralFeatures } from './spectrum';
import { downsampleForAnalysis, toMono } from './dsp';
import { applyTempoHint, normalizeBpm, refineTempoClass } from './tempo';

describe('applyTempoHint', () => {
  it('doubles the estimate when the tag names its double', () => {
    expect(applyTempoHint(90, 180)).toBe(180);
    expect(applyTempoHint(85, 170)).toBe(170);
    expect(applyTempoHint(124, 124)).toBe(124);
    // Tags are rounded; 5% off still names the double.
    expect(applyTempoHint(95.1, 185)).toBeCloseTo(190.2, 6);
  });

  it('never halves the estimate: a 140 BPM track tagged 70 stays at 140', () => {
    expect(applyTempoHint(140, 70)).toBe(140);
    expect(applyTempoHint(139.8, 70)).toBe(139.8);
    expect(applyTempoHint(170, 85)).toBe(170);
    expect(applyTempoHint(112.4, 56)).toBe(112.4);
  });

  it('leaves the estimate alone when the tag names no octave of it', () => {
    expect(applyTempoHint(124, 100)).toBe(124);
    // 3:2 and 4:3 readings are a different rhythm, not an octave.
    expect(applyTempoHint(128, 85.3)).toBe(128);
    expect(applyTempoHint(128, 96)).toBe(128);
    expect(applyTempoHint(124, undefined)).toBe(124);
    expect(applyTempoHint(124, 0)).toBe(124);
    expect(applyTempoHint(124, NaN)).toBe(124);
  });

  it('is what the analyser applies: a half-time tag does not move a 140 BPM track', () => {
    const sections = [{ bars: 48, kick: true, clap: true, hats: true, bass: true, chords: true }];
    const track = synthesizeTrack({ bpm: 140, firstDownbeat: 0.4, sections });
    const tagged = analyzeAudio(track.channels, track.sampleRate, { bpm: 70 });
    expect(tagged.bpm).toBeCloseTo(140, 1);
    expect(tagged).toEqual(analyzeAudio(track.channels, track.sampleRate));
    const bar = (4 * 60) / 140;
    const phase = ((((tagged.firstBeatTime - 0.4) % bar) + bar * 1.5) % bar) - bar / 2;
    expect(Math.abs(phase)).toBeLessThan(0.01);
  }, 20_000);

  it('is what the analyser applies: a tagged 180 BPM is not folded down to 90', () => {
    expect(normalizeBpm(180)).toBe(90);
    const sections = [{ bars: 48, kick: true, clap: true, hats: true, bass: true, chords: true }];
    const track = synthesizeTrack({ bpm: 180, firstDownbeat: 0.4, sections });
    expect(analyzeAudio(track.channels, track.sampleRate, { bpm: 180 }).bpm).toBeCloseTo(180, 1);
  }, 20_000);
});

describe('refineTempoClass', () => {
  const FULL = { kick: true, clap: true, hats: true, bass: true, chords: true };
  const spectralOf = (bpm: number) => {
    const track = synthesizeTrack({ bpm, firstDownbeat: 0.3, sections: [{ bars: 48, ...FULL }] });
    const reduced = downsampleForAnalysis(toMono(track.channels), track.sampleRate);
    return computeSpectralFeatures(reduced.samples, reduced.sampleRate);
  };

  it('moves a 3:2 reading onto the beat the kicks fold on', () => {
    // 180 BPM heard as 120 (every harmonic of 120 lands on an eighth of 180): the kicks fold
    // onto one phase at 180 and onto three at 120. The octave (90 or 180) is the fold's and
    // the tag's business.
    const refined = refineTempoClass(120, spectralOf(180));
    expect(Math.min(Math.abs(refined - 90), Math.abs(refined - 180))).toBeLessThan(0.5);
    expect(applyTempoHint(refined, 180)).toBeCloseTo(180, 0);
  });

  it('moves a 4:3 reading too; a half-time tag names the class but does not halve the tempo', () => {
    // 130 BPM heard as 86.7 and tagged 65: the tag helps to pick the class, the fold the octave.
    const refined = refineTempoClass(86.67, spectralOf(130), 65);
    expect(applyTempoHint(refined, 65)).toBeCloseTo(130, 0);
  });

  it('leaves a correct estimate alone', () => {
    expect(refineTempoClass(128, spectralOf(128))).toBe(128);
    expect(refineTempoClass(128, spectralOf(128), 128)).toBe(128);
  });
});
