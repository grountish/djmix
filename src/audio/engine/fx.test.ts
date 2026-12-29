import { OfflineAudioContext } from 'node-web-audio-api';
import { describe, expect, it } from 'vitest';
import {
  alignFx,
  type ChannelFx,
  createChannelFx,
  type DeckBeats,
  defaultFx,
  echoLevels,
  endLeave,
  FX_TYPES,
  type FxType,
  type FxUnit,
  restFx,
  sanitizeFx,
  scheduleEchoOut,
  scheduleLeave,
  setFx,
  setFxTempo,
} from './fx';
import { createMixGraph, getChannelFx, type MixGraph, setCrossfaderPosition } from './mixGraph';

const RATE = 48000;
const BPM = 120;
const BEAT = 60 / BPM;

/** The deck's beats: beat 0 at clock time 0, or moved by `offset` seconds. */
const grid = (offset = 0): DeckBeats => ({ beatAt: (t) => (t - offset) / BEAT, timeOf: (beat) => beat * BEAT + offset });

function settings(patch: Partial<Record<FxType, Partial<FxUnit>>>) {
  const fx = defaultFx();
  for (const type of Object.keys(patch) as FxType[]) fx[type] = { ...fx[type], on: true, ...patch[type] };
  return fx;
}

type Signal = (t: number) => number;
const silence: Signal = () => 0;
/** A 1 ms burst of a 3 kHz tone at each of `times`: short enough to time, high enough for every effect. */
const clicks = (times: number[]): Signal => (t) => {
  const at = times.find((s) => t >= s && t < s + 0.001);
  return at === undefined ? 0 : 0.5 * Math.sin(2 * Math.PI * 3000 * (t - at));
};
const tone = (hz: number, level = 0.25): Signal => (t) => level * Math.sin(2 * Math.PI * hz * t);

interface Channel {
  input: AudioNode;
  fx: ChannelFx;
  graph?: MixGraph;
}
type Step = [number, (channel: Channel) => void];

/**
 * Renders `signal` through a channel, running each step at its clock time. The offline renderer
 * now and then fails to come back from a pause under load ("InvalidStateError"): that render is
 * done again.
 */
async function renderChannel(signal: Signal, seconds: number, build: (ctx: OfflineAudioContext) => Channel, steps: Step[]): Promise<[Float32Array, Float32Array]> {
  let failure: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    const ctx = new OfflineAudioContext({ numberOfChannels: 2, length: Math.round(seconds * RATE), sampleRate: RATE });
    const channel = build(ctx);
    const buffer = ctx.createBuffer(2, Math.round(seconds * RATE), RATE);
    for (let c = 0; c < 2; c++) {
      const data = buffer.getChannelData(c);
      for (let i = 0; i < data.length; i++) data[i] = signal(i / RATE);
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(channel.input);
    source.start();
    const done = Promise.all(steps.map(([time, step]) => ctx.suspend(time).then(() => (step(channel), ctx.resume())))).then(
      () => null,
      (error: unknown) => error ?? 'failed',
    );
    const out = await ctx.startRendering();
    failure = await done;
    if (failure === null) return [Float32Array.from(out.getChannelData(0)), Float32Array.from(out.getChannelData(1))];
  }
  throw failure;
}

/** Renders `signal` through the effects alone; `at` changes them on the way. */
function render(signal: Signal, seconds: number, setup: (fx: ChannelFx) => void, at: [number, (fx: ChannelFx) => void][] = []): Promise<[Float32Array, Float32Array]> {
  const build = (ctx: OfflineAudioContext): Channel => {
    const input = ctx.createGain();
    input.connect(ctx.destination);
    const fx = createChannelFx(ctx, input, ctx.destination, BPM);
    setup(fx);
    return { input, fx };
  };
  return renderChannel(signal, seconds, build, at.map(([time, step]) => [time, ({ fx }) => step(fx)]));
}

const index = (t: number) => Math.round(t * RATE);
function rms(x: Float32Array, from: number, to: number): number {
  let sum = 0;
  for (let i = index(from); i < index(to); i++) sum += x[i] * x[i];
  return Math.sqrt(sum / (index(to) - index(from)));
}
function peak(x: Float32Array, from: number, to: number): number {
  let max = 0;
  for (let i = index(from); i < index(to); i++) max = Math.max(max, Math.abs(x[i]));
  return max;
}
/** When, near `t`, the sound starts (a tenth of its peak there). */
function onset(x: Float32Array, t: number): number {
  const level = peak(x, t - 0.02, t + 0.02) / 10;
  for (let i = index(t - 0.02); i < index(t + 0.02); i++) if (Math.abs(x[i]) >= level) return i / RATE;
  return NaN;
}
const either = ([left, right]: [Float32Array, Float32Array]) => Float32Array.from(left, (v, i) => (Math.abs(v) > Math.abs(right[i]) ? v : right[i]));

describe('channel effects', () => {
  it('pass the signal untouched while off', async () => {
    const music: Signal = (t) => tone(60)(t) + tone(900)(t) + clicks([0.5, 1])(t);
    const [left] = await render(music, 1.5, () => {});
    for (let i = 0; i < left.length; i += 7) expect(Math.abs(left[i] - music(i / RATE))).toBeLessThan(1e-6);
  });

  it('come after the crossfader: the echo rings on when it takes the track out', async () => {
    const build = (ctx: OfflineAudioContext): Channel => {
      const graph = createMixGraph(ctx);
      const fx = getChannelFx(graph, 'A');
      setFx(fx, settings({ echo: { length: 1, amount: 0.6 } }));
      return { input: graph.decks.A.input, fx, graph };
    };
    const out = either(await renderChannel(clicks([0.25, 1.1]), 2, build, [[0.5, ({ graph }) => setCrossfaderPosition(graph!, 1)]]));
    expect(peak(out, 0.7, 0.8)).toBeGreaterThan(0.05);
    expect(peak(out, 1.09, 1.12)).toBeLessThan(0.002);
  });

  it('resting changes nothing that is heard, and an effect works again after it', async () => {
    const music = clicks([0.1, 1.1]);
    const steps: [number, (fx: ChannelFx) => void][] = [
      [0.5, (fx) => setFx(fx, settings({ echo: { length: 0.5 }, phaser: {} }))],
      [0.7, (fx) => setFx(fx, defaultFx())],
      [1, (fx) => setFx(fx, settings({ echo: { length: 0.5 }, phaser: {} }))],
    ];
    const plain = either(await render(music, 2, () => {}, steps));
    const rested = either(await render(music, 2, restFx, [steps[0], steps[1], [0.9, restFx], steps[2]]));
    let worst = 0;
    for (let i = 0; i < plain.length; i++) worst = Math.max(worst, Math.abs(plain[i] - rested[i]));
    expect(worst).toBeLessThan(1e-4);
    expect(peak(rested, 1.345, 1.37)).toBeGreaterThan(0.05);
  });

  it('settings survive a round trip, anything odd falls back, and nothing comes back switched on', () => {
    const own = settings({ echo: { amount: 0.3, length: 0.75 } });
    expect(sanitizeFx(JSON.parse(JSON.stringify(own))).echo).toEqual({ on: false, amount: 0.3, length: 0.75 });
    expect(sanitizeFx(null)).toEqual(defaultFx());
    expect(sanitizeFx({ echo: { amount: 7, length: 3 }, roll: { amount: 'x' } })).toMatchObject({ echo: { amount: 1, length: 0.5 }, roll: { amount: 0 } });
    for (const { type, lengths } of FX_TYPES) expect(lengths, type).toContain(defaultFx()[type].length);
  });
});

describe('echo', () => {
  it('repeats exactly on the beat, left and right in turn, each quieter', async () => {
    const out = await render(clicks([0.1]), 5, (fx) => setFx(fx, settings({ echo: { length: 1, amount: 0.6 } })));
    const both = either(out);
    let last = Infinity;
    for (let n = 1; n <= 8; n++) {
      const at = 0.1 + n * BEAT;
      expect(Math.abs(onset(both, at) - onset(both, 0.1) - n * BEAT), `repeat ${n}`).toBeLessThan(0.0005);
      const level = peak(both, at - 0.01, at + 0.02);
      expect(level).toBeLessThan(last);
      last = level;
      const [left, right] = out.map((side) => rms(side, at - 0.005, at + 0.02));
      if (n % 2) expect(left).toBeGreaterThan(1.5 * right);
      else expect(right).toBeGreaterThan(1.5 * left);
    }
    expect(peak(both, 0.2, 0.55)).toBeLessThan(1e-3);
  });

  it('follows the deck tempo', async () => {
    const both = either(
      await render(clicks([0.1]), 2.5, (fx) => {
        setFx(fx, settings({ echo: { length: 1, amount: 0.5 } }));
        setFxTempo(fx, 60);
      }),
    );
    expect(peak(both, 0.5, 0.7)).toBeLessThan(1e-3);
    expect(peak(both, 1.09, 1.12)).toBeGreaterThan(0.05);
  });

  it('a new length takes over within a beat', async () => {
    const both = either(
      await render(clicks([1]), 2.5, (fx) => setFx(fx, settings({ echo: { length: 1, amount: 0.5 } })), [
        [0.5, (fx) => setFx(fx, settings({ echo: { length: 0.5, amount: 0.5 } }))],
      ]),
    );
    for (const n of [1, 2, 3]) expect(peak(both, 1 + n * 0.25 - 0.005, 1 + n * 0.25 + 0.01), `repeat ${n}`).toBeGreaterThan(0.02);
  });

  it('keeps the bass out of the repeats and at its own level', async () => {
    const bass: Signal = (t) => (t < 2 ? tone(55)(t) : 0);
    const [left] = await render(bass, 3, (fx) => setFx(fx, settings({ echo: { length: 0.5, amount: 0.6 } })));
    const own = 0.25 / Math.SQRT2;
    expect(Math.abs(20 * Math.log10(rms(left, 1, 2) / own))).toBeLessThan(1);
    expect(rms(left, 2.05, 2.4)).toBeLessThan(0.06 * own);
  });

  it('all the way up only the repeats are left; the levels only ever rise and fall one way', async () => {
    const both = either(await render(clicks([0.1]), 1, (fx) => setFx(fx, settings({ echo: { length: 1, amount: 1 } }))));
    expect(peak(both, 0.1, 0.2)).toBeLessThan(0.01);
    expect(peak(both, 0.59, 0.62)).toBeGreaterThan(0.05);
    for (let a = 0.05; a <= 1; a += 0.05) {
      expect(echoLevels(a).dry).toBeLessThanOrEqual(echoLevels(a - 0.05).dry);
      expect(echoLevels(a).repeat).toBeGreaterThan(echoLevels(a - 0.05).repeat);
    }
  });

  it('repeats that fall on the hits do not pile up', async () => {
    // As loud as a trimmed track, and the same every eighth: every repeat lands on a copy of itself.
    const hits: Signal = (t) => 0.8 * Math.sin(2 * Math.PI * 700 * t) * Math.exp(-((t % 0.25) / 0.08));
    const [dry] = await render(hits, 5, () => {});
    const [left] = await render(hits, 5, (fx) => setFx(fx, settings({ echo: { length: 0.5, amount: 0.9 } })));
    expect(20 * Math.log10(rms(left, 3, 5) / rms(dry, 3, 5))).toBeLessThan(3);
  });

  it('switched off, the tail rings on and is gone a few seconds later, however high it was', async () => {
    const both = either(
      await render(clicks([0.4, 1.2]), 9, (fx) => setFx(fx, settings({ echo: { length: 1, amount: 1 } })), [
        [0.6, (fx) => setFx(fx, settings({ echo: { on: false, length: 1, amount: 1 } }))],
      ]),
    );
    expect(peak(both, 0.88, 0.93)).toBeGreaterThan(0.05);
    // The track is back, and nothing new goes in.
    expect(peak(both, 1.19, 1.21)).toBeGreaterThan(0.4);
    expect(peak(both, 1.69, 1.72)).toBeLessThan(0.01);
    expect(peak(both, 8, 9)).toBeLessThan(1e-3);
  });
});

describe('reverb', () => {
  const tail = async (length: number) => either(await render(clicks([0.1]), 4, (fx) => setFx(fx, settings({ reverb: { length, amount: 0.8 } }))));

  it('a longer length is a longer tail', async () => {
    const [short, medium, long] = [await tail(1), await tail(2.5), await tail(6)];
    expect(rms(short, 1.3, 1.6)).toBeLessThan(0.3 * rms(medium, 1.3, 1.6));
    expect(rms(medium, 3, 3.5)).toBeLessThan(0.3 * rms(long, 3, 3.5));
    expect(rms(short, 0.15, 0.3)).toBeGreaterThan(1e-3);
  });

  it('is wide, and leaves the bass dry', async () => {
    const [left, right] = await render(clicks([0.1]), 1, (fx) => setFx(fx, settings({ reverb: {} })));
    let [sum, difference] = [0, 0];
    for (let i = index(0.2); i < index(0.8); i++) {
      sum += (left[i] + right[i]) ** 2;
      difference += (left[i] - right[i]) ** 2;
    }
    expect(difference / sum).toBeGreaterThan(0.5);
    const [bass] = await render((t) => (t < 1.5 ? tone(50)(t) : 0), 2.5, (fx) => setFx(fx, settings({ reverb: { amount: 0.6 } })));
    expect(rms(bass, 1.6, 2)).toBeLessThan(0.05 * 0.25);
  });
});

describe('roll', () => {
  /** Never repeats by itself, so a repeat can only come from the roll. */
  const music: Signal = (t) => 0.3 * Math.sin(2 * Math.PI * (300 + 200 * t) * t) + clicks([0.5, 0.875, 1.3, 1.9])(t);

  it('repeats the last slice exactly, for as long as it is on, then the track is back in place', async () => {
    const [left] = await render(music, 6, () => {}, [
      [0.9, (fx) => setFx(fx, settings({ roll: { length: 0.5 } }), grid())],
      [5, (fx) => setFx(fx, defaultFx(), grid())],
    ]);
    // Pressed at 0.9 s: from the next sixteenth (1.0 s, a hair early) it repeats the eighth before.
    const start = 1 - 0.008;
    for (let i = index(start + 0.02); i < index(start + 0.25); i += 11) {
      expect(Math.abs(left[i] - music(i / RATE - 0.25))).toBeLessThan(0.01);
      for (const n of [1, 5, 14]) expect(Math.abs(left[i + n * index(0.25)] - left[i]), `pass ${n}`).toBeLessThan(0.003);
    }
    for (let i = index(5.05); i < index(5.9); i += 11) expect(Math.abs(left[i] - music(i / RATE))).toBeLessThan(1e-3);
  });

  it('takes a shorter slice at once and records a new one for a longer', async () => {
    const [left] = await render(music, 5, (fx) => setFx(fx, defaultFx(), grid()), [
      [0.9, (fx) => setFx(fx, settings({ roll: { length: 0.5 } }), grid())],
      [1.6, (fx) => setFx(fx, settings({ roll: { length: 0.25 } }), grid())],
      [2.6, (fx) => setFx(fx, settings({ roll: { length: 1 } }), grid())],
    ]);
    const repeats = (from: number, period: number) => {
      let worst = 0;
      for (let i = index(from); i < index(from + period); i += 11) worst = Math.max(worst, Math.abs(left[i + index(period)] - left[i]));
      return worst;
    };
    expect(repeats(1.8, 0.125)).toBeLessThan(0.02);
    expect(repeats(2.2, 0.125)).toBeLessThan(0.02);
    // The track itself, while a beat of it is recorded; then that beat.
    for (let i = index(2.65); i < index(3.05); i += 11) expect(Math.abs(left[i] - music(i / RATE))).toBeLessThan(0.02);
    expect(repeats(3.5, 0.5)).toBeLessThan(0.02);
    expect(repeats(3.5, 0.125)).toBeGreaterThan(0.1);
  });

  it('more amount thins the slice out from below', async () => {
    const level = async (hz: number, amount: number) => {
      const [left] = await render(tone(hz), 2, () => {}, [[0.6, (fx) => setFx(fx, settings({ roll: { amount } }), grid())]]);
      return rms(left, 1.4, 1.9);
    };
    expect(await level(80, 0)).toBeGreaterThan(0.15);
    expect(await level(80, 0.8)).toBeLessThan(0.02);
    expect(await level(4000, 0.8)).toBeGreaterThan(0.12);
  });
});

describe('gate', () => {
  it('is open on the beat and shut after it, and finds the beat again when the deck moves', async () => {
    const [left] = await render(tone(1000), 4, (fx) => setFx(fx, settings({ gate: { length: 1 } }), grid()), [
      [2, (fx) => alignFx(fx, grid(0.2))],
    ]);
    const open = 0.25 / Math.SQRT2;
    for (const beat of [1, 2, 3]) {
      expect(rms(left, beat * BEAT + 0.005, beat * BEAT + 0.2)).toBeGreaterThan(0.95 * open);
      expect(rms(left, beat * BEAT + 0.27, beat * BEAT + 0.48)).toBeLessThan(0.02 * open);
    }
    for (const beat of [5, 6]) {
      expect(rms(left, beat * BEAT + 0.205, beat * BEAT + 0.4)).toBeGreaterThan(0.95 * open);
      expect(rms(left, beat * BEAT + 0.47, beat * BEAT + 0.68)).toBeLessThan(0.02 * open);
    }
  });

  it('half the amount closes half way', async () => {
    const [left] = await render(tone(1000), 2, (fx) => setFx(fx, settings({ gate: { length: 1, amount: 0.5 } }), grid()));
    expect(rms(left, 1.27, 1.48) / rms(left, 1.02, 1.2)).toBeCloseTo(0.5, 1);
  });
});

describe('flanger and phaser', () => {
  /** White-ish noise, and how unevenly an effect leaves its level over time in a narrow band. */
  const noise: Signal = (t) => 0.4 * ((Math.sin(t * RATE * 12.9898) * 43758.5453) % 1);
  const swing = async (type: 'flanger' | 'phaser', amount: number) => {
    const [left] = await render((t) => tone(1200)(t), 4, (fx) => setFx(fx, settings({ [type]: { length: 4, amount } }), grid()));
    const levels = Array.from({ length: 120 }, (_, i) => rms(left, 0.5 + i * 0.025, 0.525 + i * 0.025));
    return 20 * Math.log10(Math.max(...levels) / Math.min(...levels));
  };

  it.each(['flanger', 'phaser'] as const)('%s: more is always more, up to notches that go right through', async (type) => {
    const swings = [await swing(type, 0.3), await swing(type, 0.6), await swing(type, 1)];
    expect(swings[1]).toBeGreaterThan(1.5 * swings[0]);
    expect(swings[2]).toBeGreaterThan(1.5 * swings[1]);
    expect(swings[2]).toBeGreaterThan(18);
  });

  it.each(['flanger', 'phaser'] as const)('%s leaves the bass and the loudness alone', async (type) => {
    const change = async (signal: Signal) => {
      const [dry] = await render(signal, 3, () => {});
      const [wet] = await render(signal, 3, (fx) => setFx(fx, settings({ [type]: { length: 4, amount: 1 } }), grid()));
      return Math.abs(20 * Math.log10(rms(wet, 0.5, 2.9) / rms(dry, 0.5, 2.9)));
    };
    expect(await change(tone(50))).toBeLessThan(1.5);
    expect(await change(noise)).toBeLessThan(1.5);
  });
});

describe('leaving in an echo', () => {
  it('plays the last beat once more, then its echoes; the track is silent until the channel is given back', async () => {
    const beats = clicks([0.1, 0.6, 1.1, 1.6, 2.1, 2.6, 3.1, 3.6, 8]);
    const both = either(
      await render(beats, 9, () => {}, [
        [0.8, (fx) => scheduleLeave(fx, 1)],
        [7, (fx) => endLeave(fx)],
      ]),
    );
    // Its last beat (0.5–1 s, the click at 0.6) comes again at 1.1, where the track would have hit too.
    expect(peak(both, 1.09, 1.12)).toBeGreaterThan(0.4);
    // Then every eighth, the echo's own length, dying away.
    const repeats = [1.35, 1.6, 1.85, 2.1, 2.35].map((t) => peak(both, t - 0.005, t + 0.01));
    for (let i = 0; i < repeats.length; i++) {
      expect(repeats[i], `repeat ${i + 1}`).toBeGreaterThan(0.02);
      if (i > 0) expect(repeats[i]).toBeLessThan(repeats[i - 1]);
    }
    expect(peak(both, 5.5, 7)).toBeLessThan(2e-3);
    expect(peak(both, 7.99, 8.01)).toBeGreaterThan(0.4);
  });

  it('taken back, the track is there at once', async () => {
    const [left] = await render(tone(1000), 2, () => {}, [
      [0.5, (fx) => scheduleLeave(fx, 0.75)],
      [1, (fx) => endLeave(fx)],
    ]);
    expect(rms(left, 1.7, 1.9)).toBeGreaterThan(0.9 * (0.25 / Math.SQRT2));
  });
});

describe('automix echo-out', () => {
  it('catches the beat before the cut and is gone eight beats later', async () => {
    const both = either(await render((t) => (t < 0.5 ? clicks([0.2])(t) : 0), 6, (fx) => void scheduleEchoOut(fx, 0.5, BPM)));
    const repeat = (n: number) => peak(both, 0.2 + 0.5 * n - 0.01, 0.2 + 0.5 * n + 0.02);
    expect(repeat(1)).toBeGreaterThan(0.05);
    for (const n of [2, 3, 4]) expect(repeat(n)).toBeLessThan(0.7 * repeat(n - 1));
    expect(peak(both, 4.7, 6)).toBeLessThan(2e-3);
    const late = either(await render(clicks([0.6]), 2, (fx) => void scheduleEchoOut(fx, 0.5, BPM)));
    expect(peak(late, 1.05, 1.2)).toBeLessThan(2e-3);
  });

  it("leaves the user's own echo alone, and can be taken back", async () => {
    let params: AudioParam[] = [];
    await render(silence, 0.1, (fx) => {
      setFx(fx, settings({ echo: {} }));
      params = scheduleEchoOut(fx, 0.5, BPM);
    });
    expect(params).toEqual([]);
    const both = either(
      await render(clicks([0.7]), 2, (fx) => {
        expect(scheduleEchoOut(fx, 1, BPM).length).toBeGreaterThan(0);
        setFx(fx, fx.settings);
      }),
    );
    expect(peak(both, 1.15, 1.3)).toBeLessThan(1e-3);
  });
});
