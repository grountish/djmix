import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

interface Answer { ok: boolean; error?: string; stopped?: boolean }
interface StemStore {
  ready(): boolean;
  have(keys: string[]): string[];
  read(key: string): { bass: Uint8Array; drums: Uint8Array; voice: { rate: number; db: number[] } } | null;
  split(key: string, file: string): Promise<Answer>;
  stop(): void;
}
const { stemStore } = createRequire(import.meta.url)('../electron/stems.cjs') as {
  stemStore: (userData: string, options: { python: string }) => StemStore;
};

/** Stands in for Python: writes the track's name into its parts, fails on "broken", dies on "fatal". */
const SPLITTER = `#!${process.execPath}
const fs = require('fs'), path = require('path');
fs.appendFileSync(path.join(__dirname, 'starts'), 'x');
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, file, bass, drums, voice } = JSON.parse(line);
  if (file === 'fatal') { console.error('out of memory'); process.exit(3); }
  if (file === 'broken') return console.log(JSON.stringify({ id, ok: false, error: 'not a track' }));
  const write = (to, text) => { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, text); };
  write(bass, 'bass of ' + file);
  write(drums, 'drums of ' + file);
  // Only its bassline: a track split before there was more to split off.
  if (file !== 'old.mp3') write(voice, JSON.stringify({ rate: 20, db: [-20, -30] }));
  console.log(JSON.stringify({ id, ok: true, seconds: 1 }));
});
`;

describe('the stem store', () => {
  let dir: string;
  let stems: StemStore;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'stems-'));
    writeFileSync(path.join(dir, 'python'), SPLITTER);
    chmodSync(path.join(dir, 'python'), 0o755);
    stems = stemStore(dir, { python: path.join(dir, 'python') });
  });
  afterEach(() => {
    stems.stop();
    rmSync(dir, { recursive: true });
  });

  it('splits tracks with one splitter and finds them again', async () => {
    expect(stems.ready()).toBe(true);
    expect(stems.read('one|1|60')).toBeNull();
    expect(await Promise.all([stems.split('one|1|60', 'one.mp3'), stems.split('two|2|60', 'two.mp3')])).toMatchObject([{ ok: true }, { ok: true }]);
    expect(stems.have(['one|1|60', 'three', 'two|2|60'])).toEqual(['one|1|60', 'two|2|60']);
    const { bass, drums, voice } = stems.read('two|2|60')!;
    expect([bass, drums].map((part) => Buffer.from(part).toString())).toEqual(['bass of two.mp3', 'drums of two.mp3']);
    expect(voice).toEqual({ rate: 20, db: [-20, -30] });
    expect(readFileSync(path.join(dir, 'starts'), 'utf-8')).toBe('x');
  });

  it('splits a track again that lacks a part', async () => {
    await stems.split('old', 'old.mp3');
    expect(stems.have(['old'])).toEqual([]);
    expect(stems.read('old')).toBeNull();
    await stems.split('old', 'new.mp3');
    expect(stems.have(['old'])).toEqual(['old']);
  });

  it('reports a track that fails, goes on with the next, and starts again after a crash', async () => {
    expect(await stems.split('a', 'broken')).toMatchObject({ ok: false, error: 'not a track' });
    expect(await stems.split('b', 'fatal')).toMatchObject({ ok: false, stopped: true, error: expect.stringContaining('out of memory') });
    expect(await stems.split('c', 'fine.mp3')).toMatchObject({ ok: true });
    expect(stems.have(['a', 'b', 'c'])).toEqual(['c']);
  });

  it('answers when it is stopped half-way, and when Python is not there', async () => {
    const waiting = stems.split('a', 'a.mp3');
    stems.stop();
    expect(await waiting).toMatchObject({ ok: false, stopped: true });
    const none = stemStore(dir, { python: path.join(dir, 'nowhere') });
    expect(none.ready()).toBe(false);
    expect(await none.split('a', 'a.mp3')).toMatchObject({ ok: false, stopped: true });
    expect(existsSync(path.join(dir, 'stems', 'bass'))).toBe(false);
  });
});
