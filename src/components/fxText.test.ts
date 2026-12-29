import { describe, expect, it } from 'vitest';
import { FX_TYPES } from '@/audio/engine/fx';
import { amountText, lengthText, nextLength, stepLength } from './fxText';

const info = (type: string) => FX_TYPES.find((fx) => fx.type === type)!;

describe('effect readouts', () => {
  it('lengths read as a DJ counts them: parts of a beat, beats, bars, seconds', () => {
    const roll = info('roll');
    expect(roll.lengths.map((length) => lengthText(roll, length))).toEqual(['1/8', '1/4', '1/2', '1', '2', '1 bar']);
    expect([0.75, 2, 4, 16].map((length) => lengthText(roll, length, true))).toEqual(['3/4 beat', '2 beats', '1 bar', '4 bars']);
    expect(lengthText(info('reverb'), 2.5)).toBe('2.5 s');
  });

  it('the amount is a percentage; a roll with none of it plays its slice in full', () => {
    expect([amountText('echo', 0.504), amountText('gate', 1), amountText('roll', 0), amountText('roll', 0.3)]).toEqual(['50%', '100%', 'full', '30%']);
  });

  it('length steps stop at the ends; the next length after the last is the first', () => {
    const echo = info('echo');
    expect([nextLength(echo, 0.5), nextLength(echo, 2)]).toEqual([0.75, 0.25]);
    expect([stepLength(echo, 0.5, 1), stepLength(echo, 0.5, -5), stepLength(echo, 0.5, 50)]).toEqual([0.75, 0.25, 2]);
  });
});
