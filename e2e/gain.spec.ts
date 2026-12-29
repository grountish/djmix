import { expect, test } from '@playwright/test';
import { addTracks, waitForAnalysis, type DeckId } from './live';

/** The same music recorded loud and 10 dB quieter plays at one level; GAIN is for one track only. */

type Actions = {
  loadToDeck: (deck: DeckId, track: unknown) => Promise<void>;
  startDeck: (deck: DeckId) => void;
  setDeckTrim: (deck: DeckId, trimDb: number) => void;
};

test('a quiet recording plays as loud as a loud one', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => !!window.__djmix);
  await addTracks(page, [
    { id: 'loud', bodyBars: 16, level: 0.7 },
    { id: 'quiet', bodyBars: 16, level: 0.221 },
  ]);
  await waitForAnalysis(page, ['loud', 'quiet']);
  const load = (deck: DeckId, id: string) =>
    page.evaluate(
      ([deck, id]) => {
        const { actions, getState } = window.__djmix!;
        return (actions as unknown as Actions).loadToDeck(deck as DeckId, getState().tracks.find((t) => t.id === id));
      },
      [deck, id],
    );
  await load('A', 'loud');
  await load('B', 'quiet');

  // Both at once, in the body, off the channel meters.
  const levels = await page.evaluate(async () => {
    const { actions, getMeter } = window.__djmix!;
    const { startDeck, seekDeck } = actions as unknown as Actions & { seekDeck: (deck: DeckId, time: number) => void };
    const decks = ['A', 'B'] as const;
    for (const deck of decks) {
      startDeck(deck);
      seekDeck(deck, 20);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const buffer = new Float32Array(1024);
    const power = [0, 0];
    for (let n = 0; n < 80; n++) {
      decks.forEach((deck, i) => {
        getMeter(deck).getFloatTimeDomainData(buffer);
        power[i] += buffer.reduce((sum, x) => sum + x * x, 0);
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return power.map((p) => 10 * Math.log10(p));
  });
  const recorded = await page.evaluate(() => ['loud', 'quiet'].map((id) => window.__djmix!.getState().tracks.find((t) => t.id === id)!.analysis!.loudness.integratedLufs));
  console.log(`recorded at ${recorded.join(' and ')} LUFS, played ${(levels[0] - levels[1]).toFixed(2)} dB apart`);
  expect(Math.abs(levels[0] - levels[1]), 'dB between the decks').toBeLessThan(0.5);

  // "Flag mix" saves what was heard before it was pressed, the first time too.
  const flagged = await page.evaluate(async () => {
    const graph = '/src/audio/engine/liveGraph.ts';
    const { getMasterRecorder } = (await import(/* @vite-ignore */ graph)) as typeof import('../src/audio/engine/liveGraph');
    const { channels, sampleRate } = await (await getMasterRecorder()).dump();
    return { seconds: channels[0].length / sampleRate, peak: channels[0].reduce((max, x) => Math.max(max, Math.abs(x)), 0) };
  });
  expect(flagged.seconds).toBeGreaterThan(2);
  expect(flagged.peak).toBeGreaterThan(0.05);

  // GAIN belongs to the track it was set for.
  const trims = () =>
    page.evaluate(() => {
      const { getState, getMixGraph } = window.__djmix!;
      const { deckA } = getState();
      return { knob: deckA.trimDb, heard: 20 * Math.log10(getMixGraph().decks.A.input.gain.value), lufs: deckA.track!.analysis!.loudness.integratedLufs };
    });
  await page.evaluate(() => (window.__djmix!.actions as unknown as Actions).setDeckTrim('A', 5));
  await expect.poll(async () => (await trims()).heard + (await trims()).lufs).toBeCloseTo(-14 + 5, 1);
  await load('A', 'quiet');
  expect((await trims()).knob).toBe(0);
  await expect.poll(async () => (await trims()).heard + (await trims()).lufs).toBeCloseTo(-14, 1);
});
