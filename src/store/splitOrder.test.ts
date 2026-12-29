import { describe, expect, it } from 'vitest';
import type { Track } from '@/types';
import { nextToSplit } from './splitOrder';

const track = (id: string) => ({ id }) as Track;
const library = ['a', 'b', 'c', 'd'].map(track);

describe('nextToSplit', () => {
  it('takes the decks first, then the queue, then the library', () => {
    const done = new Set<string>();
    const order: string[] = [];
    for (;;) {
      const next = nextToSplit(library, [null, library[2]], ['d', 'gone', 'b'], (t) => !done.has(t.id));
      if (!next) break;
      order.push(next.id);
      done.add(next.id);
    }
    expect(order).toEqual(['c', 'd', 'b', 'a']);
  });
});
