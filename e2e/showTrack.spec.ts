import { expect, test, type Page } from '@playwright/test';
import { addTracks } from './live';

/** A click on a deck's track name finds the track in the browser, whatever is open there. */

const row = (page: Page, title: string) => page.locator('.browser-list .row').filter({ has: page.locator('.row-title').getByText(title, { exact: true }) });
const view = (page: Page) => page.locator('.browser-main .toolbar-title');

/** Whether the row is wholly inside the list's own scroll area, below its sticky header. */
const inSight = (page: Page, title: string) =>
  row(page, title).evaluate((el) => {
    const list = el.closest('.browser-list')!.getBoundingClientRect();
    const head = el.closest('table')!.querySelector('thead')!.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    return box.top >= head.bottom - 1 && box.bottom <= list.bottom + 1;
  });

test('a click on the deck title shows the track in the list', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 700 });
  await page.goto('/');
  await page.waitForFunction(() => !!window.__djmix);
  await addTracks(page, [{ id: 'middle', bodyBars: 8 }]);
  // A long list around it, without audio.
  await page.evaluate(() => {
    const entries = Array.from({ length: 80 }, (_, i) => {
      const title = `${i < 40 ? 'a' : 'z'}${String(i).padStart(2, '0')}`;
      return { id: title, title, filePath: `/${title}.mp3`, fileName: `${title}.mp3`, duration: 200, fileSize: 1, analysis: null, analysisStatus: 'error', waveformData: [0] };
    });
    (window.__djmix!.actions as { addTracks: (tracks: unknown[]) => void }).addTracks(entries);
  });
  await expect(page.locator('.browser-list .row')).toHaveCount(81);
  await page.evaluate(() => {
    const { actions, getState } = window.__djmix!;
    return (actions as { loadToDeck: (deck: string, track: unknown) => Promise<void> }).loadToDeck('B', getState().tracks.find((t) => t.id === 'middle'));
  });
  const title = page.locator('.deck-b .deck-title');
  await expect(title).toHaveText('middle.wav');
  const shown = async () => {
    await expect.poll(() => inSight(page, 'middle')).toBe(true);
    expect(await row(page, 'middle').evaluate((el) => el.getAnimations().length)).toBeGreaterThan(0);
  };

  // Further down the open list; again after scrolling away, and only when asked.
  expect(await inSight(page, 'middle')).toBe(false);
  await title.click();
  await shown();
  await page.locator('.browser-list').evaluate((el) => el.scrollTo(0, 0));
  await page.waitForTimeout(300);
  expect(await inSight(page, 'middle')).toBe(false);
  await title.click();
  await shown();
  expect(await page.evaluate(() => [window.scrollY, document.body.scrollTop, document.querySelector('.app')!.scrollTop])).toEqual([0, 0, 0]);

  // Searched away: the search goes. A BPM range the track is in stays.
  await page.getByPlaceholder('min').fill('100');
  await page.getByPlaceholder('Search').fill('z4');
  await expect(row(page, 'middle')).toHaveCount(0);
  await title.click();
  await shown();
  await expect(page.getByPlaceholder('Search')).toHaveValue('');
  await expect(page.getByPlaceholder('min')).toHaveValue('100');

  // Not in the open view: the collection opens.
  await page.getByRole('button', { name: /History/ }).click();
  await expect(view(page)).toHaveText('History');
  await title.click();
  await expect(view(page)).toHaveText('Collection');
  await shown();

  // In the open playlist: it stays open, also when a search there has to go.
  await page.getByRole('button', { name: 'New playlist' }).click();
  await page.keyboard.press('Enter');
  const name = await view(page).textContent();
  await title.click();
  await expect(view(page)).toHaveText('Collection');
  await row(page, 'middle').hover();
  await row(page, 'middle').getByLabel('Add to a playlist').selectOption({ label: name! });
  await page.locator('.browser-tree').getByRole('button', { name: new RegExp(name!) }).first().click();
  await expect(view(page)).toHaveText(name!);
  await page.getByPlaceholder('Search').fill('zzz');
  await title.click();
  await expect(view(page)).toHaveText(name!);
  await shown();
});
