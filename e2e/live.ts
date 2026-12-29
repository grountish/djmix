import { expect, type Page } from '@playwright/test';

/** What the live tests share: synthetic tracks in the page, and a 50 ms sampler of the decks. */

export interface DeckSample {
  playing: boolean;
  fader: number;
  level: number;
  track: string | null;
  /** Track seconds the deck is at. */
  time: number;
  /** Playback rate the deck shows. */
  rate: number;
}

export interface Sample {
  t: number;
  transitioning: boolean;
  status: string | null;
  A: DeckSample;
  B: DeckSample;
  master: number;
}

export type DeckId = 'A' | 'B';

export interface TrackSpec {
  id: string;
  bodyBars: number;
  /** Tempo; 128 by default. */
  bpm?: number;
  /** A kick (no bassline) in the intro: the loop style holds it on a loop. */
  kickIntro?: boolean;
  /** Recording level, 0…1; 0.5 by default. */
  level?: number;
}

/** Synthesises the tracks in the page (8-bar intro, body, 8-bar kick-only outro) and adds them. */
export function addTracks(page: Page, specs: TrackSpec[]): Promise<{ contextState: string; sampleRate: number; durations: number[] }> {
  return page.evaluate(async (specs: TrackSpec[]) => {
    const bridge = window.__djmix!;
    const actions = bridge.actions as { addTracks: (tracks: unknown[]) => void };
    // A test-only module, fetched through Vite; a variable keeps the type checker out of it.
    const synthUrl = '/src/audio/analysis/syntheticTrack.ts';
    const { synthesizeTrack } = (await import(synthUrl)) as typeof import('../src/audio/analysis/syntheticTrack');
    const ctx = bridge.getAudioContext();
    await ctx.resume();
    // Render to no device: headless Chromium's audio clock stands still (the context says
    // "running" at 0.01 s forever) whenever the machine's output device is unavailable, and the
    // whole set with it. Everything the test measures is read off the graph's own meters.
    const sinkable = ctx as AudioContext & { setSinkId?: (sink: { type: 'none' }) => Promise<void> };
    if (sinkable.setSinkId) {
      await sinkable.setSinkId({ type: 'none' });
      // The sink change leaves the context suspended until it is resumed again.
      await ctx.resume();
    }
    const make = ({ id, bodyBars, kickIntro, bpm = 128, level = 0.5 }: TrackSpec) => {
      const synth = synthesizeTrack({
        bpm,
        firstDownbeat: 0.25,
        sections: [
          kickIntro ? { bars: 8, kick: true, hats: true, chords: true } : { bars: 8, hats: true, chords: true },
          { bars: bodyBars, kick: true, bass: true, hats: true, clap: true },
          { bars: 8, kick: true, hats: true },
        ],
        sampleRate: ctx.sampleRate,
      });
      const buffer = ctx.createBuffer(2, synth.channels[0].length, ctx.sampleRate);
      for (let c = 0; c < 2; c++) {
        const out = buffer.getChannelData(c);
        const src = synth.channels[c];
        for (let i = 0; i < src.length; i++) out[i] = src[i] * level;
      }
      return {
        id,
        filePath: `${id}.wav`,
        fileName: `${id}.wav`,
        duration: buffer.duration,
        fileSize: 1,
        analysis: null,
        analysisStatus: 'pending',
        _audioBuffer: buffer,
      };
    };
    const tracks = specs.map(make);
    actions.addTracks(tracks);
    return { contextState: ctx.state, sampleRate: ctx.sampleRate, durations: tracks.map((t) => t.duration) };
  }, specs);
}

export async function waitForAnalysis(page: Page, ids: string[]): Promise<void> {
  await expect
    .poll(() => page.evaluate((ids: string[]) => ids.map((id) => window.__djmix!.getState().tracks.find((t) => t.id === id)?.analysisStatus), ids), {
      timeout: 180_000,
      intervals: [1000],
    })
    .toEqual(ids.map(() => 'complete'));
}

export async function installSampler(page: Page): Promise<void> {
  await page.evaluate(() => {
    const bridge = window.__djmix!;
    const graph = bridge.getMixGraph();
    const meters = { A: bridge.getMeter('A'), B: bridge.getMeter('B'), master: bridge.getMeter('master') };
    const buffer = new Float32Array(1024);
    const level = (analyser: AnalyserNode): number => {
      analyser.getFloatTimeDomainData(buffer);
      let sum = 0;
      for (let i = 0; i < buffer.length; i++) sum += buffer[i] * buffer[i];
      const rms = Math.sqrt(sum / buffer.length);
      return rms > 0 ? 20 * Math.log10(rms) : -120;
    };
    const probe: Sample[] = [];
    const w = window as unknown as { __probe: Sample[]; __probeTimer: number };
    w.__probe = probe;
    w.__probeTimer = window.setInterval(() => {
      const state = bridge.getState();
      const deck = (id: DeckId): DeckSample => {
        const d = id === 'A' ? state.deckA : state.deckB;
        return {
          playing: d.playback.isPlaying,
          fader: graph.decks[id].fader.gain.value,
          level: level(meters[id]),
          track: d.track?.id ?? null,
          time: d.playback.currentTime,
          rate: d.playback.playbackRate,
        };
      };
      probe.push({
        t: graph.ctx.currentTime,
        transitioning: state.automix.isTransitioning,
        status: state.automix.status,
        A: deck('A'),
        B: deck('B'),
        master: level(meters.master),
      });
    }, 50);
  });
}

export function longestGap(samples: Sample[], thresholdDb: number): number {
  let longest = 0;
  let gapStart: number | null = null;
  for (const s of samples) {
    if (s.master < thresholdDb) {
      gapStart ??= s.t;
      longest = Math.max(longest, s.t - gapStart);
    } else {
      gapStart = null;
    }
  }
  return longest;
}
