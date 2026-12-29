import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import type { PhoneStatus } from '../src/store/usePhoneRemote';
import { addTracks, waitForAnalysis } from './live';

/**
 * The queue on a phone: the app's page, the real server (on this machine only) and the phone's
 * page, driven with touches. The desktop app's preload is stood in for by the test.
 */

const { createPhoneRemote } = require('../electron/phoneRemote.cjs');

let stopServer = () => {};
test.afterEach(() => stopServer());

/** The app with a `phoneAPI`, as electron/preload.js gives it. */
async function openApp(page: Page) {
  const tell = (event: string) => (detail: unknown) => {
    page.evaluate(([event, detail]) => window.dispatchEvent(new CustomEvent(event as string, { detail })), [event, detail] as const).catch(() => {});
    return true;
  };
  const phone = createPhoneRemote({ host: '127.0.0.1', port: 0, onCommand: tell('phone:command'), onStatus: tell('phone:status') });
  stopServer = phone.stop;
  await page.exposeFunction('phoneStart', phone.start);
  await page.exposeFunction('phoneStop', phone.stop);
  await page.exposeFunction('phoneStatus', phone.status);
  await page.exposeFunction('phonePublish', phone.publish);
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, () => Promise<never>>;
    const listen = (event: string) => (handler: (detail: never) => void) => {
      const listener = (e: Event) => handler((e as CustomEvent).detail as never);
      window.addEventListener(event, listener);
      return () => window.removeEventListener(event, listener);
    };
    window.phoneAPI = {
      start: w.phoneStart,
      stop: w.phoneStop,
      status: w.phoneStatus,
      publish: w.phonePublish,
      onStatus: listen('phone:status'),
      onCommand: listen('phone:command'),
    };
  });
  await page.goto('/');
  await page.waitForFunction(() => !!window.__djmix);
  await page.evaluate(() => {
    const entries = Array.from({ length: 30 }, (_, i) => {
      const title = ['Adonde', 'Babe', 'Calor', 'Fields'][i] ?? `Track ${String(i).padStart(2, '0')}`;
      return { id: title, title, artist: `Artist ${i}`, filePath: `/${title}.mp3`, fileName: `${title}.mp3`, duration: 200, fileSize: 1, analysis: null, analysisStatus: 'error', waveformData: [0] };
    });
    (window.__djmix!.actions as unknown as { addTracks: (tracks: unknown[]) => void }).addTracks(entries);
  });
  return phone as { status: () => PhoneStatus };
}

async function openPhone(browser: Browser, url: string) {
  const context = await browser.newContext({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const page = await context.newPage();
  await page.goto(url);
  return page;
}

const appQueue = (page: Page) => page.evaluate(() => window.__djmix!.getState().queue);
const phoneQueue = (page: Page) => page.locator('#queue-rows .title').allTextContents();
const row = (page: Page, list: 'queue' | 'library', title: string) =>
  page.locator(`#${list}-rows .row`).filter({ has: page.locator('.title').getByText(title, { exact: true }) });
const middle = async (target: Locator) => {
  const box = (await target.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, top: box.y + 6, bottom: box.y + box.height - 6 };
};

/** A finger, through the browser's own input path, so that scrolling and dragging compete as on a phone. */
async function finger(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  let at = { x: 0, y: 0 };
  const touch = (type: string, points: { x: number; y: number }[]) =>
    cdp.send('Input.dispatchTouchEvent', { type: type as 'touchStart', touchPoints: points });
  return {
    down: async (x: number, y: number) => {
      at = { x, y };
      await touch('touchStart', [at]);
    },
    move: async (x: number, y: number) => {
      const from = at;
      for (let i = 1; i <= 8; i++) {
        at = { x: from.x + ((x - from.x) * i) / 8, y: from.y + ((y - from.y) * i) / 8 };
        await touch('touchMove', [at]);
      }
    },
    up: () => touch('touchEnd', []),
  };
}

test('tracks are added, moved and removed from the phone', async ({ page, browser }) => {
  const server = await openApp(page);
  await page.getByRole('button', { name: 'PHONE' }).click();
  await page.getByRole('button', { name: 'Turn on' }).click();
  await expect(page.getByRole('img', { name: /QR code/ })).toBeVisible();
  const phone = await openPhone(browser, server.status().url!);
  await expect(phone.locator('#library-rows .row')).toHaveCount(30);
  await expect(phone.locator('#notice')).toBeHidden();
  await expect(page.getByText('1 phone connected')).toBeVisible();
  await page.getByRole('button', { name: 'Close' }).click();

  const drag = async (from: Locator, to: { x: number; y: number }) => {
    const grip = await middle(from.locator('.grip'));
    const touch = await finger(phone);
    await touch.down(grip.x, grip.y);
    await touch.move(to.x, to.y);
    await touch.up();
  };
  const both = async (titles: string[]) => {
    await expect.poll(() => appQueue(page)).toEqual(titles);
    await expect.poll(() => phoneQueue(phone)).toEqual(titles);
  };

  // Into the empty queue, with a tap, then between the two.
  await drag(row(phone, 'library', 'Adonde'), await middle(phone.locator('#queue-list')));
  await both(['Adonde']);
  await phone.getByRole('button', { name: 'Add Babe to the queue' }).tap();
  await both(['Adonde', 'Babe']);
  const babe = await middle(row(phone, 'queue', 'Babe'));
  await drag(row(phone, 'library', 'Calor'), { x: babe.x, y: babe.top });
  await both(['Adonde', 'Calor', 'Babe']);

  // Another order: the last first, the first last.
  const adonde = await middle(row(phone, 'queue', 'Adonde'));
  await drag(row(phone, 'queue', 'Babe'), { x: adonde.x, y: adonde.top });
  await both(['Babe', 'Adonde', 'Calor']);
  const calor = await middle(row(phone, 'queue', 'Calor'));
  await drag(row(phone, 'queue', 'Babe'), { x: calor.x, y: calor.bottom });
  await both(['Adonde', 'Calor', 'Babe']);

  // Let go outside the queue: nothing happens.
  await drag(row(phone, 'queue', 'Babe'), await middle(phone.locator('#library-list')));
  await both(['Adonde', 'Calor', 'Babe']);

  await phone.locator('#queue').getByRole('button', { name: 'Remove Calor from the queue' }).tap();
  await both(['Adonde', 'Babe']);

  // Several taps in a row all count.
  await phone.evaluate(() => {
    for (const title of ['Track 04', 'Track 05', 'Track 06']) document.querySelector<HTMLElement>(`#library [data-id="${title}"] .act`)!.click();
  });
  await both(['Adonde', 'Babe', 'Track 04', 'Track 05', 'Track 06']);

  // A finger on a row scrolls the list and drags nothing.
  const name = await middle(row(phone, 'library', 'Track 05').locator('.name'));
  const touch = await finger(phone);
  await touch.down(name.x, name.y);
  await touch.move(name.x, name.y - 150);
  await touch.up();
  await expect.poll(() => phone.locator('#library-list').evaluate((list) => list.scrollTop)).toBeGreaterThan(50);
  await both(['Adonde', 'Babe', 'Track 04', 'Track 05', 'Track 06']);
});

test('the queue may change on the Mac while the phone is dragging', async ({ page, browser }) => {
  const server = await openApp(page);
  await page.getByRole('button', { name: 'PHONE' }).click();
  await page.getByRole('button', { name: 'Turn on' }).click();
  await page.getByRole('button', { name: 'Close' }).click();
  const act = (name: string, id: string) =>
    page.evaluate(([name, id]) => (window.__djmix!.actions as unknown as Record<string, (id: string) => void>)[name](id), [name, id]);
  for (const id of ['Adonde', 'Babe', 'Calor']) await act('addToQueue', id);
  const phone = await openPhone(browser, server.status().url!);
  await expect.poll(() => phoneQueue(phone)).toEqual(['Adonde', 'Babe', 'Calor']);

  // Held above the first row when Auto takes that row: it goes first all the same.
  const touch = await finger(phone);
  const grip = await middle(row(phone, 'library', 'Fields').locator('.grip'));
  const first = await middle(row(phone, 'queue', 'Adonde'));
  await touch.down(grip.x, grip.y);
  await touch.move(first.x, first.top);
  await act('removeFromQueue', 'Adonde');
  await page.waitForTimeout(300);
  expect(await phoneQueue(phone)).toEqual(['Adonde', 'Babe', 'Calor']);
  await touch.up();
  await expect.poll(() => appQueue(page)).toEqual(['Fields', 'Babe', 'Calor']);
  await expect.poll(() => phoneQueue(phone)).toEqual(['Fields', 'Babe', 'Calor']);

  // Taken while it is being dragged itself: it stays out.
  const own = await middle(row(phone, 'queue', 'Fields').locator('.grip'));
  const last = await middle(row(phone, 'queue', 'Calor'));
  await touch.down(own.x, own.y);
  await touch.move(last.x, last.bottom);
  await act('removeFromQueue', 'Fields');
  await page.waitForTimeout(300);
  await touch.up();
  await expect.poll(() => phoneQueue(phone)).toEqual(['Babe', 'Calor']);
  expect(await appQueue(page)).toEqual(['Babe', 'Calor']);

  // Found by searching, dragged with the keyboard still open.
  await phone.locator('#search').tap();
  await phone.locator('#search').fill('artist 17');
  await expect(phone.locator('#library-rows .row:visible')).toHaveCount(1);
  const found = await middle(row(phone, 'library', 'Track 17').locator('.grip'));
  await touch.down(found.x, found.y);
  const list = await middle(row(phone, 'queue', 'Babe'));
  await touch.move(list.x, list.top);
  await touch.up();
  await expect.poll(() => appQueue(page)).toEqual(['Track 17', 'Babe', 'Calor']);

  // Switched off, the phone says so.
  await page.getByRole('button', { name: /^PHONE/ }).click();
  await page.getByRole('button', { name: 'Turn off' }).click();
  await expect(phone.locator('#notice')).toContainText('Turned off on the Mac');
});

test('the library starts with the best next tracks', async ({ page, browser }) => {
  const server = await openApp(page);
  // By title these come last, and "Zebra" before "Zoo".
  await addTracks(page, [
    { id: 'Zebra', bodyBars: 8, bpm: 129 },
    { id: 'Zoo', bodyBars: 8, bpm: 126 },
    { id: 'Zulu', bodyBars: 8, bpm: 125 },
  ]);
  await waitForAnalysis(page, ['Zebra', 'Zoo', 'Zulu']);
  await page.getByRole('button', { name: 'PHONE' }).click();
  await page.getByRole('button', { name: 'Turn on' }).click();
  const phone = await openPhone(browser, server.status().url!);
  const list = phone.locator('#library-list');
  const titles = async (count: number) => (await phone.locator('#library-rows .title').allTextContents()).slice(0, count);
  const heading = phone.locator('#best');

  // Nothing to go by yet: A to Z.
  await expect.poll(() => titles(2)).toEqual(['Adonde', 'Babe']);
  await expect(heading).toBeHidden();

  // A track on a deck: what goes with it, then the others.
  await page.evaluate(() => {
    const { actions, getState } = window.__djmix!;
    return (actions as { loadToDeck: (deck: string, track: unknown) => Promise<void> }).loadToDeck('A', getState().tracks.find((t) => t.id === 'Zulu'));
  });
  await expect(heading).toHaveText('Best after Zulu');
  await expect.poll(() => titles(3)).toEqual(['Zoo', 'Zebra', 'Adonde']);
  await expect(phone.locator('#library-rows .divider')).toHaveText('Other tracks');

  // Once one is added, what goes with that one; not at once, under the finger.
  await phone.locator('#library').getByRole('button', { name: 'Add Zoo to the queue' }).tap();
  await expect.poll(() => appQueue(page)).toEqual(['Zoo']);
  expect(await titles(2)).toEqual(['Zoo', 'Zebra']);
  await expect(heading).toHaveText('Best after Zoo');
  await expect.poll(() => titles(2)).toEqual(['Zebra', 'Adonde']);

  // Scrolled down, the list stays as it is and offers the new order.
  await list.evaluate((el) => (el.scrollTop = 600));
  await phone.waitForTimeout(900);
  const before = await titles(40);
  await phone.locator('#queue').getByRole('button', { name: 'Remove Zoo from the queue' }).tap();
  const offer = phone.getByRole('button', { name: 'Show the best after Zulu' });
  await expect(offer).toBeVisible();
  expect(await titles(40)).toEqual(before);
  await offer.tap();
  await expect(heading).toHaveText('Best after Zulu');
  expect(await titles(2)).toEqual(['Zoo', 'Zebra']);
  expect(await list.evaluate((el) => el.scrollTop)).toBe(0);
});
