import * as webAudio from 'node-web-audio-api';
import { describe, expect, it } from 'vitest';
import { DeckPlayer, JUMP_FADE } from './deckPlayer';

const SAMPLE_RATE = 48000;

/** A buffer whose sample value is its position in seconds, so the output says where the playhead was. */
function rampBuffer(ctx: BaseAudioContext, seconds: number): AudioBuffer {
  const buffer = ctx.createBuffer(1, seconds * SAMPLE_RATE, SAMPLE_RATE);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = i / SAMPLE_RATE;
  return buffer;
}

describe('DeckPlayer.scheduleJump', () => {
  it('moves the playhead at the scheduled instant and keeps the math right until then', async () => {
    const ctx = new webAudio.OfflineAudioContext({ numberOfChannels: 1, length: 2 * SAMPLE_RATE, sampleRate: SAMPLE_RATE });
    const deck = new DeckPlayer(ctx, ctx.destination);
    await deck.load(rampBuffer(ctx, 4));
    deck.play(0);
    const at = deck.scheduleJump(1, 0.25);
    expect(at).toBeCloseTo(1, 6);
    // Before the jump the playhead still reads from the first anchor.
    expect(deck.currentTime()).toBeCloseTo(0, 6);

    // Mid-render the playhead reads from the jump anchor.
    let midway = { time: NaN, playing: false };
    ctx.suspend(1.5).then(() => {
      midway = { time: deck.currentTime(), playing: deck.isPlaying };
      ctx.resume();
    });
    const out = (await ctx.startRendering()).getChannelData(0);
    const sampleAt = (t: number) => out[Math.round(t * SAMPLE_RATE)];
    expect(sampleAt(0.5)).toBeCloseTo(0.5, 3);
    expect(sampleAt(0.999)).toBeCloseTo(0.999, 3);
    // From 1 s on the track plays from 0.25 s (once the crossfade is over).
    expect(sampleAt(1.001 + JUMP_FADE)).toBeCloseTo(0.251 + JUMP_FADE, 3);
    expect(sampleAt(1.5)).toBeCloseTo(0.75, 3);
    expect(midway.playing).toBe(true);
    expect(midway.time).toBeCloseTo(0.75, 2);
  });

  it('takes a new rate along with the jump', async () => {
    const ctx = new webAudio.OfflineAudioContext({ numberOfChannels: 1, length: 2 * SAMPLE_RATE, sampleRate: SAMPLE_RATE });
    const deck = new DeckPlayer(ctx, ctx.destination);
    await deck.load(rampBuffer(ctx, 4));
    deck.play(0);
    deck.scheduleJump(1, 1, 2);
    const out = (await ctx.startRendering()).getChannelData(0);
    // 0.5 s after the jump at double speed: one second into the track past the jump target.
    expect(out[Math.round(1.5 * SAMPLE_RATE)]).toBeCloseTo(2, 2);
    expect(deck.currentRate).toBe(2);
  });

  it('crossfades the jump instead of cutting, so the seam does not click', async () => {
    const ctx = new webAudio.OfflineAudioContext({ numberOfChannels: 1, length: 2 * SAMPLE_RATE, sampleRate: SAMPLE_RATE });
    const deck = new DeckPlayer(ctx, ctx.destination);
    await deck.load(rampBuffer(ctx, 4));
    deck.play(0);
    deck.scheduleJump(1, 0.25); // From 1.0 down to 0.25: a cut would step by 0.75 in one sample.
    const out = (await ctx.startRendering()).getChannelData(0);
    let largestStep = 0;
    for (let i = Math.round(0.9 * SAMPLE_RATE); i < Math.round(1.1 * SAMPLE_RATE); i++) {
      largestStep = Math.max(largestStep, Math.abs(out[i] - out[i - 1]));
    }
    // Spread over the fade: 0.75 / (5 ms of samples), plus the ramp's own slope.
    expect(largestStep).toBeLessThan(0.75 / (JUMP_FADE * SAMPLE_RATE) + 0.001);
    // Halfway through, both sources are at half gain.
    const mid = out[Math.round((1 + JUMP_FADE / 2) * SAMPLE_RATE)];
    expect(mid).toBeCloseTo(0.5 * (1 + JUMP_FADE / 2) + 0.5 * (0.25 + JUMP_FADE / 2), 2);
  });

  it('keeps the track in step with the requested time when the jump lands on a later block edge', async () => {
    // 44.1 kHz: 1 s is not on a render-quantum edge, so the jump lands up to a block later.
    const rate = 44100;
    const ctx = new webAudio.OfflineAudioContext({ numberOfChannels: 1, length: 2 * rate, sampleRate: rate });
    const deck = new DeckPlayer(ctx, ctx.destination);
    const buffer = ctx.createBuffer(1, 4 * rate, rate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = i / rate;
    await deck.load(buffer);
    deck.play(0);
    const at = deck.scheduleJump(1, 0.25);
    expect(at).toBeGreaterThan(1);
    // The playhead math agrees: the jump lands later, on the same line.
    expect(deck.getAnchor()!.trackTime).toBeCloseTo(0.25 + (at - 1), 9);
    const out = (await ctx.startRendering()).getChannelData(0);
    // As if the jump had happened at exactly 1 s: 0.5 s later the track is at 0.75 s.
    expect(out[Math.round(1.5 * rate)]).toBeCloseTo(0.75, 4);
  });

  it('a pause before a pending jump silences the outgoing source too', async () => {
    const ctx = new webAudio.OfflineAudioContext({ numberOfChannels: 1, length: 2 * SAMPLE_RATE, sampleRate: SAMPLE_RATE });
    const deck = new DeckPlayer(ctx, ctx.destination);
    await deck.load(rampBuffer(ctx, 4));
    deck.play(0);
    ctx.suspend(0.8).then(() => {
      deck.scheduleJump(1, 0.25);
      deck.pause();
      ctx.resume();
    });
    const out = (await ctx.startRendering()).getChannelData(0);
    // Silent well before the jump would have landed, and after it.
    expect(out[Math.round(0.9 * SAMPLE_RATE)]).toBe(0);
    expect(out[Math.round(1.2 * SAMPLE_RATE)]).toBe(0);
  });

  it('only moves the paused position when the deck is stopped', async () => {
    const ctx = new webAudio.OfflineAudioContext({ numberOfChannels: 1, length: SAMPLE_RATE, sampleRate: SAMPLE_RATE });
    const deck = new DeckPlayer(ctx, ctx.destination);
    await deck.load(rampBuffer(ctx, 4));
    deck.scheduleJump(0.5, 1.5);
    expect(deck.isPlaying).toBe(false);
    expect(deck.currentTime()).toBe(1.5);
  });
});

describe('a file cut a hair after its first beat', () => {
  it('starts and jumps that much later, in step with the beat', async () => {
    const ctx = new webAudio.OfflineAudioContext({ numberOfChannels: 1, length: 4 * SAMPLE_RATE, sampleRate: SAMPLE_RATE });
    const deck = new DeckPlayer(ctx, ctx.destination);
    await deck.load(rampBuffer(ctx, 4));
    deck.seek(-0.05);
    expect(deck.currentTime()).toBe(0);
    deck.setRate(1.25);
    deck.play(1);
    const at = deck.scheduleJump(2, -0.05);
    expect(at).toBeCloseTo(2 + 0.05 / 1.25, 2);
    const out = (await ctx.startRendering()).getChannelData(0);
    const sampleAt = (t: number) => out[Math.round(t * SAMPLE_RATE)];
    expect(sampleAt(1.03)).toBe(0);
    // As if the track had been at -0.05 s at the start, and at the jump.
    expect(sampleAt(1.5)).toBeCloseTo(-0.05 + 0.5 * 1.25, 3);
    expect(sampleAt(2.5)).toBeCloseTo(-0.05 + 0.5 * 1.25, 3);
  });

  it('takes anything further back for the start of the track', async () => {
    const ctx = new webAudio.OfflineAudioContext({ numberOfChannels: 1, length: SAMPLE_RATE, sampleRate: SAMPLE_RATE });
    const deck = new DeckPlayer(ctx, ctx.destination);
    await deck.load(rampBuffer(ctx, 4));
    deck.seek(-3);
    deck.play(0);
    const out = (await ctx.startRendering()).getChannelData(0);
    expect(out[Math.round(0.5 * SAMPLE_RATE)]).toBeCloseTo(0.5, 3);
  });
});
