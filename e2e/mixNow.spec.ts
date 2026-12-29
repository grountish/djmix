import { expect, test } from '@playwright/test';
import { addTracks, type DeckId, installSampler, longestGap, type Sample, waitForAnalysis } from './live';

/**
 * Mix now, live, pressed when it is hardest: four seconds before the track runs out, with the
 * set held at a tempo neither track has. The outgoing deck has to jump back a phrase or more to
 * make room, the two must blend without a gap, and the tempo must stay where it is held. Then
 * Mix now with the playing track run out: the other one simply plays.
 */

const HOLD_BPM = 130;
const BPM = { a: 126, b: 132 };
const SECONDS_LEFT = 4;
const GAP_DB = -45;

interface Actions {
  loadToDeck: (deck: DeckId, track: unknown) => Promise<void>;
  setMasterVolume: (volume: number) => void;
  setTempoHold: (hold: { on?: boolean; bpm?: number }) => void;
  startDeck: (deck: DeckId) => void;
  seekDeck: (deck: DeckId, time: number) => void;
  triggerAutomix: (timing: 'now' | 'end') => void;
}

test('Mix now four seconds before the end, at a held tempo: blends, never jumps', async ({ page }) => {
  await page.addInitScript(() => localStorage.clear());
  await page.goto('/');
  await page.waitForFunction(() => !!window.__djmix);
  const { durations } = await addTracks(page, [
    { id: 'late-a', bodyBars: 24, bpm: BPM.a },
    { id: 'late-b', bodyBars: 24, bpm: BPM.b, kickIntro: true },
  ]);
  await waitForAnalysis(page, ['late-a', 'late-b']);
  await installSampler(page);

  await page.evaluate(async (bpm) => {
    const bridge = window.__djmix!;
    const actions = () => bridge.actions as unknown as Actions;
    const track = (id: string) => bridge.getState().tracks.find((t) => t.id === id)!;
    actions().setMasterVolume(0.5);
    await actions().loadToDeck('A', track('late-a'));
    await actions().loadToDeck('B', track('late-b'));
    actions().setTempoHold({ on: true, bpm });
  }, HOLD_BPM);
  const bpmOf = (deck: DeckId) =>
    page.evaluate((deck) => {
      const state = window.__djmix!.getState();
      const { track, playback } = deck === 'A' ? state.deckA : state.deckB;
      return track!.analysis!.bpm * playback.playbackRate;
    }, deck);
  // Both stopped decks take the held tempo at once.
  await expect.poll(() => bpmOf('A')).toBeCloseTo(HOLD_BPM, 2);
  await expect.poll(() => bpmOf('B')).toBeCloseTo(HOLD_BPM, 2);

  await page.evaluate((time) => {
    const actions = window.__djmix!.actions as unknown as Actions;
    actions.seekDeck('A', time);
    actions.startDeck('A');
  }, durations[0] - SECONDS_LEFT * (HOLD_BPM / BPM.a) - 1);
  await page.waitForTimeout(1000);
  // The decks show where the mix is once there is one, not what Mix now would do.
  const framed = () =>
    page.locator('.wave-overview').evaluateAll((canvases) =>
      (canvases as HTMLCanvasElement[]).map((canvas) => {
        const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
        for (let i = 0; i < data.length; i += 4) if (data[i] === 240 && data[i + 1] === 228 && data[i + 2] === 200) return true;
        return false;
      }),
    );
  await expect.poll(() => page.evaluate(() => window.__djmix!.getState().automix.next !== null)).toBe(true);
  expect(await framed()).toEqual([false, false]);
  await page.evaluate(() => {
    window.__djmix!.setPlanPolicy({ maxOverlapBars: 16 });
    (window.__djmix!.actions as unknown as Actions).triggerAutomix('now');
  });
  const pressed = await page.evaluate(() => {
    const state = window.__djmix!.getState();
    const { plan } = state.automix.next!;
    return { kind: plan.kind, overlapBars: plan.overlapBars, loop: plan.outgoingLoop ?? null, status: state.automix.status };
  });
  expect(pressed.kind).toBe('blend');
  expect(pressed.overlapBars).toBeGreaterThanOrEqual(8);
  expect(pressed.loop).not.toBeNull();
  await expect.poll(framed).toEqual([true, true]);

  // The top bar: only the time to the next track, then its name; the plan on hover.
  const bar = page.locator('.nextmix-text');
  await expect(bar).toHaveText(/^Next track in \d+:\d\d$/);
  await expect(bar).toHaveAttribute('title', /bass swap/);
  await expect(bar).toHaveText('Mixing → late-b.wav', { timeout: 15_000 });

  await expect
    .poll(() => page.evaluate(() => window.__djmix!.getState().automix.isTransitioning), { timeout: 90_000, intervals: [1000] })
    .toBe(false);
  await page.waitForTimeout(1500);
  expect(await framed()).toEqual([false, false]);
  expect(await bpmOf('B')).toBeCloseTo(HOLD_BPM, 2);

  // The last deck runs out; Mix now then plays the other one instead of restarting it.
  await page.evaluate((id) => {
    const bridge = window.__djmix!;
    return (bridge.actions as unknown as Actions).loadToDeck('A', bridge.getState().tracks.find((t) => t.id === id)!);
  }, 'late-a');
  await page.evaluate((time) => (window.__djmix!.actions as unknown as Actions).seekDeck('B', time), durations[1] - 1);
  await expect
    .poll(() => page.evaluate(() => window.__djmix!.getState().deckB.playback.ended ?? false), { timeout: 10_000, intervals: [100] })
    .toBe(true);
  const probe = await page.evaluate(() => (window as unknown as { __probe: Sample[] }).__probe.slice());
  await page.evaluate(() => (window.__djmix!.actions as unknown as Actions).triggerAutomix('now'));
  await page.waitForTimeout(500);
  const after = await page.evaluate(() => {
    const { deckA, deckB, automix } = window.__djmix!.getState();
    return { a: deckA.playback.isPlaying, b: deckB.playback.isPlaying, mixing: automix.isTransitioning };
  });
  expect(after).toEqual({ a: true, b: false, mixing: false });

  // The blend itself, off the meters.
  const start = probe.findIndex((s) => s.transitioning);
  const end = probe.findIndex((s, i) => i > start && !s.transitioning);
  const mix = probe.slice(start, end);
  const jumps = mix.slice(1).flatMap((s, i) => (mix[i].A.playing && mix[i].A.time - s.A.time > 1 ? [mix[i].A.time - s.A.time] : []));
  expect(jumps.length, 'the outgoing deck jumps back').toBeGreaterThan(0);
  const both = mix.filter((s) => s.A.playing && s.B.playing && s.A.level > GAP_DB && s.B.level > GAP_DB);
  const together = both.length ? both[both.length - 1].t - both[0].t : 0;
  expect(together, 'seconds both tracks are heard together').toBeGreaterThan(8);
  const first = probe.findIndex((s) => s.master > GAP_DB);
  const gap = longestGap(probe.slice(first, end), GAP_DB);
  expect(gap, 'master silence').toBeLessThan(0.3);
  // The status line's tempo: held before, during and after.
  const rates = mix.filter((s) => s.A.playing).map((s) => s.A.rate * BPM.a);
  expect(Math.max(...rates.map((bpm) => Math.abs(bpm - HOLD_BPM)))).toBeLessThan(0.2);
  console.log(
    `${pressed.status}\nboth heard for ${together.toFixed(1)} s · A jumps back ${jumps.map((s) => `${s.toFixed(1)} s`).join(', ')} · longest gap ${gap.toFixed(2)} s`,
  );
});
