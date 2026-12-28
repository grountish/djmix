import { describe, expect, it } from 'vitest';
import { analyzeAudio } from './analyzeAudio';
import { anchoredClock } from './beatClock';
import { measureLoudness } from './loudness';
import { BUTTERWORTH4_Q, filtfilt, lowpass } from './dsp';
import { synthesizeTrack, type SyntheticSection } from './syntheticTrack';

const FULL = { kick: true, clap: true, hats: true, bass: true, chords: true };
const HOUSE_ARRANGEMENT: SyntheticSection[] = [
  { bars: 16, kick: true, hats: true },
  { bars: 32, ...FULL },
  { bars: 16, chords: true, hats: true },
  { bars: 8, chords: true, clap: true, hats: true },
  { bars: 48, ...FULL },
  { bars: 16, kick: true, hats: true },
];

/** Signed distance from `time` to the nearest bar line of a grid through `downbeat`. */
function barPhaseError(time: number, downbeat: number, bpm: number): number {
  const bar = (4 * 60) / bpm;
  return ((((time - downbeat) % bar) + bar * 1.5) % bar) - bar / 2;
}

describe('track analysis', () => {
  it('locks a constant-tempo grid, its downbeats and its phrases', () => {
    const track = synthesizeTrack({ bpm: 123.45, firstDownbeat: 0.37, sections: HOUSE_ARRANGEMENT });
    const analysis = analyzeAudio(track.channels, track.sampleRate);
    const period = 60 / analysis.bpm;

    expect(analysis.bpm).toBeCloseTo(123.45, 3);
    expect(analysis.tempo.isConstant).toBe(true);

    // Every true beat over 4.4 minutes against the fitted grid.
    const errors = track.beatTimes.map((time) => {
      const beat = Math.round((time - analysis.firstBeatTime) / period);
      return analysis.firstBeatTime + beat * period - time;
    });
    expect(Math.max(...errors) - Math.min(...errors)).toBeLessThan(0.0001); // no drift
    expect(Math.abs(errors[0])).toBeLessThan(0.002); // kick attack sits within 2 ms

    expect(Math.abs(barPhaseError(analysis.firstBeatTime, 0.37, 123.45))).toBeLessThan(0.002);
    expect(analysis.phrases.map((p) => p.startBar)).toEqual([0, 16, 48, 72, 120]);
    expect(analysis.phrases.map((p) => p.label)).toEqual(['intro', 'drop', 'build', 'drop', 'outro']);
    expect(analysis.bars.lowDb).toHaveLength(136);
  });

  it('puts the phrase grid on the section boundaries, not on in-phrase chord changes', () => {
    // 32 bars of chords (a new chord every bar) and hats, then the drop. The bar-to-bar
    // chord changes must not outvote the one real boundary at bar 32.
    const track = synthesizeTrack({
      bpm: 126,
      firstDownbeat: 0.25,
      sections: [{ bars: 32, chords: true, hats: true }, { bars: 64, ...FULL }, { bars: 16, kick: true, hats: true }],
    });
    const analysis = analyzeAudio(track.channels.map((c) => c.map((v) => v * 0.5)), track.sampleRate);
    expect(analysis.phrases.map((p) => [p.label, p.startBar])).toEqual([
      ['intro', 0],
      ['drop', 32],
      ['outro', 96],
    ]);
  });

  it('puts the beat on the claps, not on a harder off-beat bass stab', () => {
    // The stabs are louder and more percussive than the kick, so both the onset fold and the
    // punch rule would put the grid on the off-beats; the claps on 2 and 4 settle it.
    const bpm = 126;
    const track = synthesizeTrack({
      bpm,
      firstDownbeat: 0.5,
      sections: [{ bars: 64, kick: true, clap: true, bass: true, chords: true, offbeatStab: true }],
    });
    const analysis = analyzeAudio(track.channels, track.sampleRate);
    expect(analysis.bpm).toBeCloseTo(bpm, 2);
    expect(Math.abs(barPhaseError(analysis.firstBeatTime, 0.5, bpm))).toBeLessThan(0.01);
  });

  it('keeps slower house in its own octave', () => {
    const track = synthesizeTrack({ bpm: 100, firstDownbeat: 1.234, sections: HOUSE_ARRANGEMENT });
    expect(analyzeAudio(track.channels, track.sampleRate).bpm).toBeCloseTo(100, 2);
  });

  it('finds the downbeat from chord changes when there are no claps', () => {
    const track = synthesizeTrack({
      bpm: 126,
      firstDownbeat: 0.7,
      sections: [
        { bars: 8, kick: true, hats: true },
        { bars: 48, kick: true, hats: true, bass: true, chords: true },
        { bars: 8, kick: true, hats: true },
      ],
    });
    const analysis = analyzeAudio(track.channels, track.sampleRate);
    expect(Math.abs(barPhaseError(analysis.firstBeatTime, 0.7, 126))).toBeLessThan(0.002);
  });

  it('follows drifting tempo through a breakdown without losing the beat count', () => {
    const track = synthesizeTrack({ bpm: 120, endBpm: 124, firstDownbeat: 0.5, sections: HOUSE_ARRANGEMENT });
    const analysis = analyzeAudio(track.channels, track.sampleRate);

    expect(analysis.tempo.isConstant).toBe(false);
    const clock = anchoredClock(analysis.tempo.anchors!, 60 / analysis.bpm);
    // Beat 0 is the first downbeat, which is the first true beat.
    const kickBars = new Set<number>();
    HOUSE_ARRANGEMENT.reduce((bar, section) => {
      if (section.kick) for (let b = bar; b < bar + section.bars; b++) kickBars.add(b);
      return bar + section.bars;
    }, 0);
    track.beatTimes.forEach((time, beat) => {
      if (kickBars.has(Math.floor(beat / 4))) expect(Math.abs(clock.timeOf(beat) - time)).toBeLessThan(0.005);
    });
    expect(analysis.phrases.map((p) => p.startBar)).toEqual([0, 16, 48, 72, 120]);
  });

  it('keeps the straight grid when only the low end moves between sections', () => {
    // The claps never move; the low end hits late, early or on time by section (other bass sounds).
    const lagsMs = [-20, 25, 0, 25, -20];
    const sectionBeats = 16 * 4;
    const bpm = 140;
    const layer = (part: { kick?: boolean; clap?: boolean; hats?: boolean }) =>
      synthesizeTrack({ bpm, firstDownbeat: 0.4, sections: [{ bars: 16 * lagsMs.length, ...part }] });
    const tops = layer({ clap: true, hats: true });
    const { sampleRate } = tops;
    const low = filtfilt(layer({ kick: true }).channels[0], BUTTERWORTH4_Q.map((q) => lowpass(150, sampleRate, q)));
    const cut = (section: number) => Math.round((tops.beatTimes[section * sectionBeats] - 0.1) * sampleRate);
    const mix = tops.channels[0].slice();
    lagsMs.forEach((ms, section) => {
      const lag = Math.round((ms / 1000) * sampleRate);
      for (let i = cut(section); i < cut(section + 1); i++) mix[i] += low[i - lag] ?? 0;
    });

    const analysis = analyzeAudio([mix, mix.slice()], sampleRate);
    expect(analysis.bpm).toBeCloseTo(bpm, 1);
    expect(analysis.tempo.isConstant).toBe(true);
    const period = 60 / bpm;
    const phase = ((((analysis.firstBeatTime - 0.4) % period) + period * 1.5) % period) - period / 2;
    expect(Math.abs(phase)).toBeLessThan(0.004);
  }, 20_000);

  it('follows a locally shifted section without miscounting beats', () => {
    // A steady track whose bars 48–80 sit 8 ms late (an edit), then back on the grid.
    const bpm = 123;
    const track = synthesizeTrack({ bpm, firstDownbeat: 0.25, sections: HOUSE_ARRANGEMENT });
    const shift = Math.round(0.008 * track.sampleRate);
    const cut = (beat: number) => Math.round((track.beatTimes[beat] - 0.1) * track.sampleRate);
    const [from, to] = [cut(48 * 4), cut(80 * 4)];
    const channels = track.channels.map((c) => {
      const out = new Float32Array(c.length);
      out.set(c.subarray(0, from));
      out.set(c.subarray(from, to - shift), from + shift);
      out.set(c.subarray(to), to);
      return out;
    });
    const shifted = (beat: number) => beat >= 48 * 4 && beat < 80 * 4;
    const truth = track.beatTimes.map((time, beat) => time + (shifted(beat) ? shift / track.sampleRate : 0));

    const analysis = analyzeAudio(channels, track.sampleRate);
    expect(analysis.bpm).toBeCloseTo(bpm, 2);
    expect(analysis.tempo.isConstant).toBe(false);
    const clock = anchoredClock(analysis.tempo.anchors!, 60 / analysis.bpm);
    // Beat 0 is the first downbeat, which is the first true beat. Every kick away from the edit
    // points (bars 72–80 are shifted and have kicks) sits within 2 ms of the truth.
    const kickBars = new Set<number>();
    HOUSE_ARRANGEMENT.reduce((bar, section) => {
      if (section.kick) for (let b = bar; b < bar + section.bars; b++) kickBars.add(b);
      return bar + section.bars;
    }, 0);
    truth.forEach((time, beat) => {
      const nearEdit = Math.min(Math.abs(beat - 72 * 4), Math.abs(beat - 80 * 4)) <= 8;
      if (kickBars.has(Math.floor(beat / 4)) && !nearEdit) {
        expect(Math.abs(clock.timeOf(beat) - time)).toBeLessThan(0.002);
      }
    });
    // The local tempo never strays: no phantom tempo from miscounted beats.
    for (let beat = 0; beat < truth.length - 1; beat++) {
      expect(Math.abs((clock.timeOf(beat + 1) - clock.timeOf(beat)) * (bpm / 60) - 1)).toBeLessThan(0.01);
    }
  });
});

describe('measureLoudness', () => {
  const sampleRate = 44100;
  const sine = (amplitude: number, hz: number, phase = 0) => {
    const x = new Float32Array(sampleRate * 10);
    for (let i = 0; i < x.length; i++) x[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / sampleRate + phase);
    return x;
  };

  it('reads a -23 dBFS 1 kHz stereo sine as -23 LUFS (EBU Tech 3341)', () => {
    const amplitude = Math.pow(10, -23 / 20);
    const { integratedLufs } = measureLoudness([sine(amplitude, 1000), sine(amplitude, 1000)], sampleRate);
    expect(integratedLufs).toBeCloseTo(-23, 1);
  });

  it('finds the true peak between samples', () => {
    // Samples of this sine never exceed 0.354 (-9 dBFS); the waveform peaks at 0.5 (-6 dBTP).
    const { truePeakDb } = measureLoudness([sine(0.5, sampleRate / 4, Math.PI / 4)], sampleRate);
    expect(truePeakDb).toBeGreaterThan(-6.3);
    expect(truePeakDb).toBeLessThan(-5.8);
  });
});
