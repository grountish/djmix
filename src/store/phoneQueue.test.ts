import { describe, expect, it } from 'vitest';
import type { Track } from '@/types';
import { applyPhoneCommand, phoneLibrary, phoneLive, type PhoneRules, walkQueue } from './phoneQueue';

const track = (id: string, bpm: number | null = 128, extra: Partial<Track> = {}): Track =>
  ({
    id,
    fileName: `${id}.mp3`,
    filePath: `/${id}.mp3`,
    duration: 200.4,
    fileSize: 1,
    analysis: bpm === null ? null : { bpm, key: null, loudness: { integratedLufs: -9 } },
    analysisStatus: bpm === null ? 'pending' : 'complete',
    ...extra,
  }) as unknown as Track;

const within6 = (from: Track, to: Track) => !!from.analysis && !!to.analysis && Math.abs(from.analysis.bpm - to.analysis.bpm) <= 6;

describe('applyPhoneCommand', () => {
  const place = (id: string, before: string | null, after: string | null) => ({ op: 'place', id, before, after }) as const;

  it('adds, moves and removes', () => {
    expect(applyPhoneCommand(['a', 'b'], place('c', 'b', 'a'))).toEqual(['a', 'c', 'b']);
    expect(applyPhoneCommand(['a', 'b'], place('c', null, 'b'))).toEqual(['a', 'b', 'c']);
    expect(applyPhoneCommand(['a', 'b', 'c'], place('c', 'a', null))).toEqual(['c', 'a', 'b']);
    expect(applyPhoneCommand(['a', 'b'], { op: 'remove', id: 'a' })).toEqual(['b']);
  });

  it('keeps the place when the row below has left the queue', () => {
    // Dropped above "a", which Auto has just put on a deck.
    expect(applyPhoneCommand(['b', 'c'], place('x', 'a', null))).toEqual(['x', 'b', 'c']);
    // Dropped between "b" and "gone".
    expect(applyPhoneCommand(['a', 'b', 'c'], place('x', 'gone', 'b'))).toEqual(['a', 'b', 'x', 'c']);
    expect(applyPhoneCommand(['a', 'b'], place('x', 'gone', 'gone too'))).toEqual(['x', 'a', 'b']);
    expect(applyPhoneCommand([], place('x', 'gone', null))).toEqual(['x']);
  });

  it('returns the same queue when nothing changes', () => {
    const queue = ['a', 'b'];
    expect(applyPhoneCommand(queue, { op: 'remove', id: 'x' })).toBe(queue);
    expect(applyPhoneCommand(queue, place('b', null, 'a'))).toBe(queue);
  });
});

describe('phoneLibrary', () => {
  it('lists by title and leaves the covers and paths out', () => {
    const list = phoneLibrary([track('b', 128, { title: 'Zulu' }), track('a', null, { artwork: 'data:image/png;base64,AA' })]);
    expect(list.map((t) => t.title)).toEqual(['a', 'Zulu']);
    expect(list[0]).toEqual({ id: 'a', title: 'a', artist: '', bpm: null, key: null, seconds: 200, art: true });
    expect(list[1].bpm).toBe('128.0');
  });
});

describe('walkQueue', () => {
  it('marks what Auto cannot reach from the track before, and ends on the last it can', () => {
    const queue = [track('far', 140), track('near', 126), track('step', 132), track('raw', null), track('old')];
    // 126, then 132, but never 140 (8 away from 132).
    const walk = walkQueue(queue, track('now', 124), new Set(['old']), within6);
    expect(walk.notes).toEqual({ far: 'far', raw: 'unready', old: 'played' });
    expect(walk.last?.id).toBe('step');
    // A step in between brings it within reach.
    const bridged = walkQueue([...queue, track('bridge', 137)], track('now', 124), new Set(['old']), within6);
    expect(bridged.notes).toEqual({ raw: 'unready', old: 'played' });
    expect(bridged.last?.id).toBe('far');
  });

  it('says nothing about tempo without a rule, or with nothing on the decks', () => {
    const far = track('far', 90);
    expect(walkQueue([far], track('now'), new Set())).toEqual({ notes: {}, last: far });
    expect(walkQueue([far], null, new Set(), within6)).toEqual({ notes: {}, last: far });
    expect(walkQueue([], null, new Set())).toEqual({ notes: {}, last: null });
  });
});

describe('phoneLive', () => {
  const [a, b, c, d] = [track('a'), track('b'), track('c', 150), track('d', 127)];
  const off = { track: null, loading: null, playing: false };
  const on = (t: Track) => ({ ...off, track: t, playing: true });
  /** Ranks nothing, only shows what it was asked. */
  const rank = (_: Track, tracks: Track[]) => tracks;
  const base: Parameters<typeof phoneLive>[0] = {
    tracks: [a, b, c, d],
    queue: ['c', 'gone'],
    played: [],
    auto: true,
    direction: 'any',
    style: 'blend',
    incoming: null,
    decks: { A: off, B: off },
  };
  const live = (input: Partial<typeof base>, rules: PhoneRules = {}) => phoneLive({ ...base, ...input }, { rank, ...rules });

  it('shows the playing deck first, then the one waiting', () => {
    const shown = live({ decks: { A: { ...off, track: b }, B: on(a) } });
    expect(shown.decks).toEqual([
      { deck: 'B', id: 'a', playing: true },
      { deck: 'A', id: 'b', playing: false },
    ]);
    expect(shown.queue).toEqual(['c']);
  });

  it('shows a track on its way to a deck, and not one that has been played', () => {
    expect(live({ played: ['b'], decks: { A: on(a), B: { ...off, track: b } } }).decks).toHaveLength(1);
    expect(live({ played: ['b'], decks: { A: on(a), B: { ...off, track: b, loading: c } } }).decks[1].id).toBe('c');
  });

  it('leaves out a waiting track that Auto will replace', () => {
    const decks = { A: on(a), B: { ...off, track: c } };
    expect(live({ decks }, { follows: within6, rank }).decks).toHaveLength(1);
    expect(live({ auto: false, decks }, { follows: within6, rank }).decks).toHaveLength(2);
  });

  it('ranks what is left for after the last track Auto gets to', () => {
    const rules = { follows: within6, rank };
    // The queue's end, then what waits on a deck, then what plays.
    expect(live({ queue: ['b'], decks: { A: on(a), B: off } }, rules).best).toEqual({ after: 'b', ids: ['c', 'd'] });
    expect(live({ queue: [], decks: { A: on(a), B: { ...off, track: b } } }, rules).best).toEqual({ after: 'b', ids: ['c', 'd'] });
    expect(live({ queue: [], played: ['d'], decks: { A: on(a), B: off } }, rules).best).toEqual({ after: 'a', ids: ['b', 'c'] });
    // One Auto won't get to doesn't count, but it is in the queue all the same.
    expect(live({ queue: ['c'], decks: { A: on(a), B: off } }, rules).best).toEqual({ after: 'a', ids: ['b', 'd'] });
    // In the middle of a mix: the deck coming in, whichever it is.
    expect(live({ queue: [], incoming: 'A', decks: { A: on(a), B: on(b) } }, rules).best?.after).toBe('a');
    expect(live({ queue: [], incoming: 'B', decks: { A: on(a), B: on(b) } }, rules).best?.after).toBe('b');
  });

  it('ranks by tempo and key when it is given no other way', () => {
    const keyed = (id: string, bpm: number, tonic: number, camelot: string) =>
      track(id, null, { analysis: { bpm, key: { tonic, mode: 'minor', camelot, confidence: 1, source: 'tag' }, phrases: [], loudness: { integratedLufs: -9 } } as never });
    const now = keyed('now', 124, 9, '8A');
    // The same tempo in the same key, then in the farthest one, then a step up.
    const others = [keyed('step', 129, 9, '8A'), keyed('clash', 124, 3, '2A'), keyed('twin', 124, 9, '8A')];
    const { best } = phoneLive({ ...base, tracks: [now, ...others], queue: [], decks: { A: on(now), B: off } });
    expect(best?.after).toBe('now');
    expect(best?.ids[0]).toBe('twin');
    expect(best?.ids).toHaveLength(3);
  });

  it('has no ranking without a track to go by', () => {
    const raw = track('raw', null);
    expect(live({ queue: [] }, { rank }).best).toBeNull();
    expect(live({ tracks: [a, raw], queue: [], decks: { A: on(raw), B: off } }, { rank }).best).toBeNull();
  });
});
