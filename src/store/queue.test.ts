import { describe, expect, it } from 'vitest';
import { placeInQueue } from './queue';

describe('placeInQueue', () => {
  const queue = ['a', 'b', 'c'];

  it('adds a new track where it is dropped, or last', () => {
    expect(placeInQueue(queue, 'x', 'b')).toEqual(['a', 'x', 'b', 'c']);
    expect(placeInQueue(queue, 'x', null)).toEqual(['a', 'b', 'c', 'x']);
    expect(placeInQueue([], 'x', null)).toEqual(['x']);
    // The track it was dropped before has started playing meanwhile.
    expect(placeInQueue(queue, 'x', 'gone')).toEqual(['a', 'b', 'c', 'x']);
  });

  it('moves a queued track instead of adding it twice', () => {
    expect(placeInQueue(queue, 'c', 'a')).toEqual(['c', 'a', 'b']);
    expect(placeInQueue(queue, 'a', 'c')).toEqual(['b', 'a', 'c']);
    expect(placeInQueue(queue, 'a', null)).toEqual(['b', 'c', 'a']);
  });

  it('is the same queue when nothing moves', () => {
    for (const [id, before] of [['a', 'b'], ['b', 'b'], ['c', null]] as const) expect(placeInQueue(queue, id, before)).toBe(queue);
  });
});
