import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

/** The server behind the phone page (electron/phoneRemote.cjs), on this machine only. */
const { createPhoneRemote, localAddress, parseCommand } = createRequire(import.meta.url)('../electron/phoneRemote.cjs');

const commands: unknown[] = [];
let windowOpen = true;
const make = () =>
  createPhoneRemote({
    host: '127.0.0.1',
    port: 0,
    onCommand: (command: unknown) => (commands.push(command), windowOpen),
    onStatus: () => {},
  });
let phone = make();

afterEach(() => {
  phone.stop();
  phone = make();
  commands.length = 0;
  windowOpen = true;
});

const post = (url: string, body: string) => fetch(`${url}queue`, { method: 'POST', body });

describe('the phone server', () => {
  it('answers only addresses with the key, a new one each time', async () => {
    const { url } = await phone.start();
    expect((await fetch(url)).status).toBe(200);
    const { origin } = new URL(url);
    for (const path of ['/', '/phone.js', '/events', '/wrong/', `/${'A'.repeat(22)}/`]) {
      expect((await fetch(origin + path)).status, path).toBe(404);
    }
    expect((await fetch(`${origin}/queue`, { method: 'POST', body: '{"op":"remove","id":"a"}' })).status).toBe(404);
    phone.stop();
    expect(phone.status()).toEqual({ on: false, url: null, phones: 0 });
    await expect(fetch(url)).rejects.toThrow();
    expect(new URL((await phone.start()).url).pathname).not.toBe(new URL(url).pathname);
  });

  it('serves no other files', async () => {
    const { url } = await phone.start();
    const { hostname, port, pathname } = new URL(url);
    // Sent raw: fetch would tidy the dots away.
    const raw = (path: string) =>
      new Promise<string>((resolve) => {
        let text = '';
        const socket = connect(Number(port), hostname, () => socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
        socket.on('data', (data) => (text += data)).on('close', () => resolve(text.split('\r\n')[0]));
      });
    for (const path of ['../main.js', '..%2fmain.js', 'phone/../../main.js', '__proto__', 'constructor', 'art/%']) {
      expect(await raw(pathname + path), path).toContain('404');
    }
  });

  it('takes queue requests and nothing else', async () => {
    const { url } = await phone.start();
    expect((await post(url, '{"op":"place","id":"a","before":"b","extra":1}')).status).toBe(204);
    expect((await post(url, '{"op":"remove","id":"a"}')).status).toBe(204);
    expect(commands).toEqual([
      { op: 'place', id: 'a', before: 'b', after: null },
      { op: 'remove', id: 'a' },
    ]);
    for (const body of ['', '[]', 'null', '{"op":"clear","id":"a"}', '{"op":"place"}', '{"op":"place","id":"a","before":{}}', `{"op":"remove","id":"${'x'.repeat(5000)}"}`]) {
      expect((await post(url, body)).status, body.slice(0, 40)).toBe(400);
    }
    expect(commands).toHaveLength(2);
    windowOpen = false;
    expect((await post(url, '{"op":"remove","id":"a"}')).status).toBe(503);
  });

  it('gives a new phone the latest news, and says goodbye', async () => {
    const { url } = await phone.start();
    phone.publish({ library: '["old"]', live: '{}' });
    phone.publish({ library: '["new"]' });
    const answer = await fetch(`${url}events`);
    expect(phone.status().phones).toBe(1);
    const text = answer.text();
    phone.publish({ live: '{"auto":true}' });
    phone.stop();
    const heard = await text;
    expect(heard).not.toContain('old');
    expect(heard).toMatch(/event: library\ndata: \["new"\]\n\n[^]*data: \{"auto":true\}\n\nevent: off/);
  });

  it('serves covers as pictures only', async () => {
    const { url } = await phone.start();
    phone.publish({ artwork: [['a b', 'data:image/png;base64,AQID'], ['x', 'data:text/html;base64,AQID'], ['s', 'data:image/svg+xml;base64,AQID']] });
    const cover = await fetch(`${url}art/a%20b`);
    expect(cover.headers.get('content-type')).toBe('image/png');
    expect([...new Uint8Array(await cover.arrayBuffer())]).toEqual([1, 2, 3]);
    expect((await fetch(`${url}art/x`)).status).toBe(404);
    expect((await fetch(`${url}art/s`)).status).toBe(404);
  });

  it('takes another port when its own is in use', async () => {
    const { url } = await phone.start();
    const other = createPhoneRemote({ host: '127.0.0.1', port: Number(new URL(url).port), onCommand: () => true, onStatus: () => {} });
    const second = await other.start();
    expect(new URL(second.url).port).not.toBe(new URL(url).port);
    expect((await fetch(second.url)).status).toBe(200);
    other.stop();
  });
});

it('picks the address on the local network', () => {
  const v4 = (address: string, internal = false) => [{ family: 'IPv4', address, internal }];
  expect(localAddress({ lo0: v4('127.0.0.1', true), utun3: v4('10.8.0.2'), bridge100: v4('192.168.2.1'), en0: v4('192.168.1.20') })).toBe('192.168.1.20');
  expect(localAddress({ lo0: v4('127.0.0.1', true), en5: v4('169.254.3.4'), bridge100: v4('192.168.2.1') })).toBe('192.168.2.1');
  expect(localAddress({ utun3: v4('10.8.0.2') })).toBeNull();
});

it('reads a request', () => {
  expect(parseCommand('{"op":"place","id":"a"}')).toEqual({ op: 'place', id: 'a', before: null, after: null });
  expect(parseCommand('{"op":"place","id":""}')).toBeNull();
});
