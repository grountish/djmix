import { describe, expect, it } from 'vitest';
import type { Track } from '@/types';
import { applyPhoneCommand, phoneLibrary, phoneLive, queueNotes } from './phoneQueue';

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

describe('queueNotes', () => {
  it('marks what Auto cannot reach from the track before', () => {
    const queue = [track('far', 140), track('near', 126), track('step', 132), track('raw', null), track('old')];
    // 126, then 132, but never 140 (8 away from 132).
    expect(queueNotes(queue, track('now', 124), new Set(['old']), within6)).toEqual({ far: 'far', raw: 'unready', old: 'played' });
    // A step in between brings it within reach.
    expect(queueNotes([...queue, track('bridge', 137)], track('now', 124), new Set(['old']), within6)).toEqual({ raw: 'unready', old: 'played' });
  });

  it('says nothing about tempo without a rule, or with nothing on the decks', () => {
    expect(queueNotes([track('far', 90)], track('now'), new Set())).toEqual({});
    expect(queueNotes([track('far', 90)], null, new Set(), within6)).toEqual({});
  });
});

describe('phoneLive', () => {
  const [a, b, c] = [track('a'), track('b'), track('c', 150)];
  const off = { track: null, loading: null, playing: false };
  const base = { tracks: [a, b, c], queue: ['c', 'gone'], played: [], auto: true };

  it('shows the playing deck first, then the one waiting', () => {
    const decks = { A: { ...off, track: b }, B: { ...off, track: a, playing: true } };
    const live = phoneLive({ ...base, decks });
    expect(live.decks).toEqual([
      { deck: 'B', id: 'a', playing: true },
      { deck: 'A', id: 'b', playing: false },
    ]);
    expect(live.queue).toEqual(['c']);
  });

  it('shows a track on its way to a deck, and not one that has been played', () => {
    const playing = { ...off, track: a, playing: true };
    expect(phoneLive({ ...base, played: ['b'], decks: { A: playing, B: { ...off, track: b } } }).decks).toHaveLength(1);
    expect(phoneLive({ ...base, played: ['b'], decks: { A: playing, B: { ...off, track: b, loading: c } } }).decks[1].id).toBe('c');
  });

  it('leaves out a waiting track that Auto will replace', () => {
    const decks = { A: { ...off, track: a, playing: true }, B: { ...off, track: c } };
    expect(phoneLive({ ...base, decks }, within6).decks).toHaveLength(1);
    expect(phoneLive({ ...base, auto: false, decks }, within6).decks).toHaveLength(2);
  });
});
