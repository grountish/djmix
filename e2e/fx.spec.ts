import { expect, type Page, test } from '@playwright/test';
import type { FxSettings, FxType } from '../src/audio/engine/fx';
import { addTracks, type DeckId, waitForAnalysis } from './live';

/**
 * The deck effects, live: that repeats and rolls stay on the beat in the browser's own audio
 * engine (its feedback loops run a block late, which the offline tests can't see), how they
 * are played, and a deck leaving in an echo, by hand and with Auto on.
 */

interface Actions {
  loadToDeck: (deck: DeckId, track: unknown) => Promise<void>;
  startDeck: (deck: DeckId) => void;
  setAutomixEnabled: (enabled: boolean) => void;
  cueDeckAt: (deck: DeckId, time: number) => void;
}

const deckFx = (page: Page, deck: DeckId, type: FxType) =>
  page.evaluate(([deck, type]) => window.__djmix!.getState()[deck === 'A' ? 'deckA' : 'deckB'].fx[type as FxType], [deck, type] as const);
const playing = (page: Page) =>
  page.evaluate(() => {
    const { deckA, deckB } = window.__djmix!.getState();
    return { A: deckA.playback.isPlaying, B: deckB.playback.isPlaying };
  });
const pad = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

async function open(page: Page): Promise<void> {
  await page.goto('/');
  await page.waitForFunction(() => !!window.__djmix);
}

async function loadBoth(page: Page): Promise<void> {
  await addTracks(page, [{ id: 'fx-a', bodyBars: 24 }, { id: 'fx-b', bodyBars: 24 }]);
  await waitForAnalysis(page, ['fx-a', 'fx-b']);
  await page.evaluate(async () => {
    const { actions, getState } = window.__djmix!;
    const { loadToDeck, startDeck } = actions as unknown as Actions;
    const { tracks } = getState();
    await loadToDeck('A', tracks.find((t) => t.id === 'fx-a'));
    await loadToDeck('B', tracks.find((t) => t.id === 'fx-b'));
    startDeck('A');
  });
  await expect.poll(async () => (await playing(page)).A).toBe(true);
}

test('echoes and rolls keep to the beat in the browser, and everything at once is cheap', async ({ page }) => {
  await open(page);
  const result = await page.evaluate(async () => {
    const [fxUrl, nodesUrl] = ['/src/audio/engine/fx.ts', '/src/audio/engine/fxNodes.ts'];
    const { createChannelFx, defaultFx, setFx } = (await import(fxUrl)) as typeof import('../src/audio/engine/fx');
    const { measureFeedbackLag } = (await import(nodesUrl)) as typeof import('../src/audio/engine/fxNodes');
    const lag = await measureFeedbackLag();
    const RATE = 48000;
    const grid = { beatAt: (t: number) => t / 0.5, timeOf: (beat: number) => beat * 0.5 };
    const render = async (seconds: number, signal: (t: number) => number, at: number, change: (fx: FxSettings) => void) => {
      const ctx = new OfflineAudioContext(2, seconds * RATE, RATE);
      const input = ctx.createGain();
      input.connect(ctx.destination);
      const fx = createChannelFx(ctx, input, ctx.destination, 120);
      const buffer = ctx.createBuffer(1, seconds * RATE, RATE);
      buffer.getChannelData(0).forEach((_, i, data) => (data[i] = signal(i / RATE)));
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(input);
      source.start();
      const settings = defaultFx();
      change(settings);
      if (at === 0) setFx(fx, settings, grid);
      else void ctx.suspend(at).then(() => (setFx(fx, settings, grid), ctx.resume()));
      const started = performance.now();
      const out = await ctx.startRendering();
      return { out, share: (performance.now() - started) / 1000 / seconds };
    };

    // One click, eight repeats: how far each is from its beat, in samples.
    const click = await render(5, (t) => (t >= 0.1 && t < 0.101 ? 0.5 * Math.sin(2 * Math.PI * 3000 * (t - 0.1)) : 0), 0, (fx) => (fx.echo = { on: true, amount: 0.6, length: 1 }));
    const either = click.out.getChannelData(0).map((v, i) => Math.max(Math.abs(v), Math.abs(click.out.getChannelData(1)[i])));
    const onset = (from: number) => {
      const window = either.slice(from - 960, from + 960);
      const level = Math.max(...window) / 10;
      return from - 960 + window.findIndex((v) => v >= level);
    };
    const first = onset(0.1 * RATE);
    const late = Array.from({ length: 8 }, (_, n) => onset(first + (n + 1) * 0.5 * RATE) - first - (n + 1) * 0.5 * RATE);

    // A roll of a sixteenth held for four seconds: how far its last pass is from its first.
    const music = (t: number) => 0.3 * Math.sin(2 * Math.PI * (300 + 200 * t) * t);
    const roll = (await render(5, music, 0.9, (fx) => (fx.roll = { on: true, amount: 0, length: 0.25 }))).out.getChannelData(0);
    let drift = 0;
    let loudest = 0;
    for (let i = Math.round(1.05 * RATE); i < 1.2 * RATE; i++) {
      drift = Math.max(drift, Math.abs(roll[i + 30 * 0.125 * RATE] - roll[i]));
      loudest = Math.max(loudest, Math.abs(roll[i]));
    }

    const all = await render(20, music, 0, (fx) => Object.values(fx).forEach((unit) => (unit.on = true)));
    const none = await render(20, music, 0, () => {});
    return { lag, late, drift, loudest, share: { all: all.share, none: none.share } };
  });
  console.log('feedback lag', result.lag, 'samples · echoes late by', result.late, 'samples · roll drift', result.drift.toFixed(4), '· share of real time', result.share);
  for (const samples of result.late) expect(Math.abs(samples)).toBeLessThan(24);
  expect(result.loudest).toBeGreaterThan(0.25);
  expect(result.drift).toBeLessThan(0.01);
  expect(result.share.all).toBeLessThan(0.15);
});

test('switches and knobs: a click latches, a hold plays, a drag sets amount and length', async ({ page }) => {
  await page.addInitScript(() => sessionStorage.getItem('kept') ?? (localStorage.clear(), sessionStorage.setItem('kept', '1')));
  await open(page);
  await loadBoth(page);
  const echo = pad(page, 'Deck A Echo');
  await echo.click();
  expect((await deckFx(page, 'A', 'echo')).on).toBe(true);
  await expect(echo).toHaveAttribute('aria-pressed', 'true');
  await echo.click();
  expect((await deckFx(page, 'A', 'echo')).on).toBe(false);

  // Held: on at once, off on letting go. The roll plays only while its deck does.
  const roll = pad(page, 'Deck A Roll');
  await roll.hover();
  await page.mouse.down();
  await expect.poll(async () => (await deckFx(page, 'A', 'roll')).on).toBe(true);
  await page.waitForTimeout(400);
  await page.mouse.up();
  expect((await deckFx(page, 'A', 'roll')).on).toBe(false);
  await pad(page, 'Deck B Roll').click();
  expect((await deckFx(page, 'B', 'roll')).on).toBe(false);

  // Dragged up and to the right while held: more of it, one length longer, then off again.
  const box = (await echo.boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 44, y - 39, { steps: 6 });
  await expect.poll(() => deckFx(page, 'A', 'echo')).toEqual({ on: true, amount: 0.8, length: 0.75 });
  await page.mouse.up();
  expect(await deckFx(page, 'A', 'echo')).toEqual({ on: false, amount: 0.8, length: 0.75 });
  // On already, a drag adjusts it and leaves it on.
  await echo.click();
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 26, { steps: 4 });
  await page.mouse.up();
  expect(await deckFx(page, 'A', 'echo')).toEqual({ on: true, amount: 0.6, length: 0.75 });

  // The knob, without playing it: the wheel, a click for the next length, a drag, the keys.
  const verb = pad(page, 'Deck A Reverb');
  await verb.hover();
  await page.mouse.wheel(0, -100);
  await expect.poll(async () => (await deckFx(page, 'A', 'reverb')).amount).toBe(0.55);
  const knob = page.getByRole('slider', { name: 'Deck A Reverb amount' });
  await expect(knob).toHaveText('55%');
  await expect(knob).toHaveText('2.5 s');
  await knob.click();
  expect(await deckFx(page, 'A', 'reverb')).toEqual({ on: false, amount: 0.55, length: 6 });
  await knob.click();
  expect((await deckFx(page, 'A', 'reverb')).length).toBe(1);
  await knob.hover();
  await page.mouse.down();
  await page.mouse.move((await knob.boundingBox())!.x + 90, (await knob.boundingBox())!.y - 30, { steps: 6 });
  await page.mouse.up();
  const turned = await deckFx(page, 'A', 'reverb');
  expect(turned).toMatchObject({ on: false, length: 1 });
  expect(turned.amount).toBeGreaterThan(0.8);
  await knob.focus();
  await page.keyboard.press('ArrowRight');
  await verb.focus();
  await page.keyboard.press('Space');
  expect(await deckFx(page, 'A', 'reverb')).toEqual({ ...turned, on: true, length: 2.5 });

  // Settings outlive a restart; nothing comes back switched on.
  await page.waitForTimeout(700);
  await open(page);
  expect(await deckFx(page, 'A', 'echo')).toEqual({ on: false, amount: 0.6, length: 0.75 });
});

test('echo out: the deck leaves and stops, by hand; with Auto on the next track takes over', async ({ page }) => {
  await page.addInitScript(() => localStorage.clear());
  await open(page);
  await loadBoth(page);
  const leave = page.getByRole('group', { name: 'Deck A effects' }).getByRole('button', { name: 'Echo out' });
  // The master, sampled every 20 ms: the tail must be heard after the deck has stopped, then end.
  await page.evaluate(() => {
    const { getMeter, getMixGraph, getState } = window.__djmix!;
    const [meter, samples] = [getMeter('master'), new Float32Array(1024)];
    const log: { t: number; db: number; a: boolean }[] = [];
    (window as unknown as { __log: typeof log }).__log = log;
    setInterval(() => {
      meter.getFloatTimeDomainData(samples);
      const rms = Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length);
      log.push({ t: getMixGraph().ctx.currentTime, db: 20 * Math.log10(rms + 1e-6), a: getState().deckA.playback.isPlaying });
    }, 20);
  });
  await page.waitForTimeout(6000);
  await pad(page, 'Deck A Gate').click();
  await leave.click();
  await expect.poll(async () => (await playing(page)).A, { timeout: 2000 }).toBe(false);
  await expect.poll(async () => (await deckFx(page, 'A', 'gate')).on, { timeout: 3000 }).toBe(false);
  await page.waitForTimeout(5000);
  const log = await page.evaluate(() => (window as unknown as { __log: { t: number; db: number; a: boolean }[] }).__log);
  const stopped = log.find((s, i) => i > 0 && !s.a && log[i - 1].a)!.t;
  const loudest = (from: number, to: number) => Math.max(...log.filter((s) => s.t >= stopped + from && s.t < stopped + to).map((s) => s.db));
  console.log('echo out: before', loudest(-1, 0).toFixed(1), 'dB · 0.6–1.2 s after', loudest(0.6, 1.2).toFixed(1), '· 4–5 s after', loudest(4, 5).toFixed(1));
  expect(loudest(0.6, 1.2)).toBeGreaterThan(-45);
  expect(loudest(4, 5)).toBeLessThan(-55);

  // The channel is its own again: the deck plays on, heard.
  await page.evaluate(() => (window.__djmix!.actions as unknown as Actions).startDeck('A'));
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => (window as unknown as { __log: { db: number }[] }).__log.slice(-10).map((s) => s.db)).then((db) => Math.max(...db))).toBeGreaterThan(-35);

  // Pressed twice, it stays.
  await leave.click();
  await leave.click();
  await page.waitForTimeout(1200);
  expect(await playing(page)).toEqual({ A: true, B: false });

  await page.evaluate(() => (window.__djmix!.actions as unknown as Actions).setAutomixEnabled(true));
  await page.waitForTimeout(1500);
  await leave.click();
  await expect.poll(() => playing(page), { timeout: 5000 }).toEqual({ A: false, B: true });
  await page.waitForTimeout(1500);
  const state = await page.evaluate(() => {
    const { automix, played, deckA } = window.__djmix!.getState();
    return { auto: automix.enabled, played, leaving: deckA.leaving };
  });
  expect(state).toEqual({ auto: true, played: ['fx-a'], leaving: false });
});
