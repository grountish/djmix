import { expect, test, type Page } from '@playwright/test';
import { addTracks, waitForAnalysis } from './live';

/**
 * Playlists the way they are used: made and named in the sidebar, files imported into the open
 * one, tracks dragged in and into another order, all of it still there after a reload — and Auto
 * keeping to one.
 */

/** Ten seconds of a 120 BPM click, as a file to import. */
function wavFile(name: string, pitch: number) {
  const rate = 22050;
  const samples = rate * 10;
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + samples * 2, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    const t = (i % (rate / 2)) / rate;
    buffer.writeInt16LE(Math.round(20000 * Math.exp(-t * 30) * Math.sin(2 * Math.PI * pitch * t)), 44 + i * 2);
  }
  return { name, mimeType: 'audio/wav', buffer };
}

const titles = (page: Page) => page.locator('.track-table .row-title').allTextContents();
/** By its title alone: a row's text also holds its playlist menu. */
const row = (page: Page, title: string) => page.locator('.row').filter({ has: page.locator('.row-title').getByText(title, { exact: true }) });
const playlist = (page: Page, name: string) => page.locator('.playlist', { hasText: name });

async function create(page: Page, name: string) {
  await page.getByRole('button', { name: 'New playlist' }).click();
  await page.getByLabel('Playlist name').fill(name);
  await page.keyboard.press('Enter');
  await expect(page.locator('.toolbar-title')).toHaveText(name);
}

async function importFiles(page: Page, button: string, files: ReturnType<typeof wavFile>[]) {
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: button }).click();
  await (await chooser).setFiles(files);
}

test('playlists: make, import into, reorder, keep', async ({ page }) => {
  await page.goto('/');
  const [one, two, three] = [wavFile('one.wav', 60), wavFile('two.wav', 70), wavFile('three.wav', 80)];

  await create(page, 'Disco');
  await importFiles(page, '+ Import into Disco', [one, two]);
  await expect.poll(() => titles(page)).toEqual(['one', 'two']);

  // A file the library already has joins the playlist without a second copy.
  await create(page, 'Techno');
  await importFiles(page, '+ Import into Techno', [two, three]);
  await expect.poll(() => titles(page)).toEqual(['two', 'three']);
  await expect(page.getByRole('button', { name: /Collection/ })).toContainText('3');

  // Its own order, by dragging.
  const rows = page.locator('.track-table .row');
  await rows.nth(1).dragTo(rows.nth(0), { targetPosition: { x: 200, y: 3 } });
  await expect.poll(() => titles(page)).toEqual(['three', 'two']);

  // From the collection: dropped on the name, and from the row's menu into a new one.
  await page.getByRole('button', { name: /Collection/ }).click();
  await row(page, 'three').dragTo(playlist(page, 'Disco'));
  await expect(playlist(page, 'Disco').locator('.tree-count')).toHaveText('3');
  await row(page, 'one').getByLabel('Add to a playlist').selectOption('New playlist…');
  await page.getByLabel('Playlist name').fill('Warm-up');
  await page.keyboard.press('Enter');
  await expect(playlist(page, 'Warm-up').locator('.tree-count')).toHaveText('1');

  // Taking a track out leaves it in the collection.
  await playlist(page, 'Disco').locator('.tree-item').click();
  await row(page, 'two').getByRole('button', { name: '×' }).click();
  await expect.poll(() => titles(page)).toEqual(['one', 'three']);
  await expect(page.getByRole('button', { name: /Collection/ })).toContainText('3');

  // Searching stays inside the open playlist.
  await page.getByPlaceholder('Search').fill('thr');
  await expect.poll(() => titles(page)).toEqual(['three']);
  await page.getByPlaceholder('Search').fill('');

  // Deleting asks once more.
  await playlist(page, 'Warm-up').hover();
  await page.getByRole('button', { name: 'Delete Warm-up' }).click();
  await page.getByRole('button', { name: 'Delete?' }).click();
  await expect(page.locator('.playlist-label')).toHaveText(['Disco', 'Techno']);

  // The library is saved a second after its last change.
  await page.waitForTimeout(1500);
  await page.reload();
  await expect(page.locator('.playlist-label')).toHaveText(['Disco', 'Techno']);
  await playlist(page, 'Techno').locator('.tree-item').click();
  await expect.poll(() => titles(page)).toEqual(['three', 'two']);
});

test('Auto keeps to its playlist', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => !!window.__djmix);
  // Long enough that no mix is due while this looks on. Two tracks suit it better than "far", the only one in the playlist.
  await addTracks(page, [
    { id: 'playing', bodyBars: 80 },
    { id: 'near', bodyBars: 24 },
    { id: 'near-too', bodyBars: 24 },
    { id: 'far', bodyBars: 24, bpm: 134 },
  ]);
  await waitForAnalysis(page, ['playing', 'near', 'near-too', 'far']);
  const cued = () => page.evaluate(() => window.__djmix!.getState().deckB.track?.id ?? null);

  await page.evaluate(async () => {
    const bridge = window.__djmix!;
    const actions = bridge.actions as unknown as {
      loadToDeck: (deck: 'A' | 'B', track: unknown) => Promise<void>;
      startDeck: (deck: 'A' | 'B') => void;
      setAutomixEnabled: (on: boolean) => void;
    };
    await actions.loadToDeck('A', bridge.getState().tracks.find((t) => t.id === 'playing'));
    actions.startDeck('A');
    actions.setAutomixEnabled(true);
  });
  await expect.poll(cued, 'the whole collection: a best match').toMatch(/^near/);

  await row(page, 'far').getByLabel('Add to a playlist').selectOption('New playlist…');
  await page.keyboard.press('Enter');
  await playlist(page, 'Playlist 1').locator('.tree-item').click();
  await page.getByRole('button', { name: 'Auto plays only this' }).click();
  await expect(page.locator('.playlist-auto')).toBeVisible();
  await page.getByRole('button', { name: 'SKIP' }).click();
  await expect.poll(cued, 'the playlist only').toBe('far');
});
