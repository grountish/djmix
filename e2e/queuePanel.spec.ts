import { expect, test, type Page } from '@playwright/test';

/** The queue pinned beside the track list: dropped into, put in order, emptied, and still there after a reload. */

const row = (page: Page, title: string) => page.locator('.row').filter({ has: page.locator('.row-title').getByText(title, { exact: true }) });
const queued = (page: Page, title: string) => page.locator('.queue-row').filter({ has: page.locator('.row-title').getByText(title, { exact: true }) });

/** Library entries without audio: this test only moves them about. */
async function addEntries(page: Page) {
  await page.waitForFunction(() => !!window.__djmix);
  await page.evaluate(() => {
    const entries = [
      ['Adonde', 'Ceru Javu'],
      ['Babe', 'Elkka'],
      ['Calor', 'Impact Band'],
      ['Fields', 'Patricia'],
    ].map(([title, artist], i) => ({
      id: title,
      title,
      artist,
      filePath: `/${title}.mp3`,
      fileName: `${title}.mp3`,
      duration: 200 + i * 30,
      fileSize: 1,
      analysis: null,
      analysisStatus: 'error',
      waveformData: [0],
    }));
    (window.__djmix!.actions as unknown as { addTracks: (tracks: unknown[]) => void }).addTracks(entries);
  });
  await expect(page.locator('.row')).toHaveCount(4);
}

test('the queue can be pinned beside the list and filled by dragging', async ({ page }) => {
  await page.goto('/');
  await addEntries(page);
  const panel = page.getByRole('region', { name: 'Queue' });
  const order = () => panel.locator('.row-title').allTextContents();
  await expect(panel).toHaveCount(0);
  await page.getByRole('button', { name: 'Pin the queue', exact: true }).click();
  await expect(panel).toBeVisible();
  // The list keeps its place, left of the panel.
  await expect(page.locator('.browser-main .toolbar-title')).toHaveText('Collection');
  const [list, side] = [await page.locator('.browser-main').boundingBox(), await panel.boundingBox()];
  expect(side!.x).toBeGreaterThanOrEqual(list!.x + list!.width - 1);

  // Into the empty panel, with + on a row, then between the two.
  await row(page, 'Adonde').dragTo(panel.locator('.queue-list'));
  await row(page, 'Babe').hover();
  await row(page, 'Babe').getByTitle('Add to the queue').click();
  await expect.poll(order).toEqual(['Adonde', 'Babe']);
  await row(page, 'Calor').dragTo(queued(page, 'Babe'), { targetPosition: { x: 80, y: 4 } });
  await expect.poll(order).toEqual(['Adonde', 'Calor', 'Babe']);

  // Another order: the last first. A queued track dropped from the list moves, it isn't doubled.
  await queued(page, 'Babe').dragTo(queued(page, 'Adonde'), { targetPosition: { x: 80, y: 4 } });
  await expect.poll(order).toEqual(['Babe', 'Adonde', 'Calor']);
  await row(page, 'Babe').dragTo(queued(page, 'Calor'), { targetPosition: { x: 80, y: 22 } });
  await expect.poll(order).toEqual(['Adonde', 'Calor', 'Babe']);
  await expect(page.locator('.tree-queue .tree-count')).toHaveText('3');

  await queued(page, 'Calor').hover();
  await panel.getByRole('button', { name: 'Remove Calor from the queue' }).click();
  await expect.poll(order).toEqual(['Adonde', 'Babe']);

  // Pinned from the queue's own view, the list goes back to the collection.
  await panel.getByRole('button', { name: 'Unpin the queue' }).click();
  await expect(panel).toHaveCount(0);
  await page.locator('.tree-queue .tree-item').click();
  await expect(page.locator('.browser-main .toolbar-title')).toHaveText('Queue');
  await page.getByRole('button', { name: 'Pin the queue', exact: true }).click();
  await expect(page.locator('.browser-main .toolbar-title')).toHaveText('Collection');

  await page.reload();
  await expect(panel).toBeVisible();
});
