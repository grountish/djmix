import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultFx } from '@/audio/engine/fx';
import { clampHoldBpm, DEFAULT_MIXER_PREFS, loadMixerPrefs, saveMixerPrefs } from './mixerPrefs';

const KEY = 'djmix.mixerPrefs';

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('mixer preferences', () => {
  it('keep the held tempo', () => {
    saveMixerPrefs({ ...DEFAULT_MIXER_PREFS, hold: { on: true, bpm: 127.5 } });
    expect(loadMixerPrefs().hold).toEqual({ on: true, bpm: 127.5 });
  });

  it('saved before there was a held tempo load with it off', () => {
    localStorage.setItem(KEY, JSON.stringify({ crossfader: { curve: 'smooth', reverse: false }, syncMode: 'bar', bridge: null, mixStyle: 'loop' }));
    expect(loadMixerPrefs()).toMatchObject({ syncMode: 'bar', mixStyle: 'loop', hold: { on: false, bpm: 130 } });
  });

  it('start with drum breaks, whatever was set before there were any, and keep the choice', () => {
    localStorage.setItem(KEY, JSON.stringify({ mixStyle: 'loop' }));
    expect(loadMixerPrefs()).toMatchObject({ mixStyle: 'blend', bridge: 'break' });
    for (const choice of [{ mixStyle: 'blend', bridge: 'drums' }, { mixStyle: 'blend', bridge: null }, { mixStyle: 'loop', bridge: null }] as const) {
      saveMixerPrefs({ ...DEFAULT_MIXER_PREFS, ...choice });
      expect(loadMixerPrefs()).toMatchObject(choice);
    }
  });

  it("keep how a deck's effects are set, but switch none on", () => {
    const own = defaultFx();
    own.echo = { on: true, amount: 0.8, length: 0.75 };
    saveMixerPrefs({ ...DEFAULT_MIXER_PREFS, fx: { A: own, B: defaultFx() } });
    expect(loadMixerPrefs().fx.A.echo).toEqual({ on: false, amount: 0.8, length: 0.75 });
    expect(loadMixerPrefs().fx.B).toEqual(defaultFx());
  });

  it('never hold a tempo outside 60–200 BPM, or none at all', () => {
    expect([clampHoldBpm(130.04), clampHoldBpm(20), clampHoldBpm(999)]).toEqual([130, 60, 200]);
    expect([clampHoldBpm(NaN), clampHoldBpm('130'), clampHoldBpm(undefined)]).toEqual([null, null, null]);
    localStorage.setItem(KEY, JSON.stringify({ hold: { on: true, bpm: 'fast' } }));
    expect(loadMixerPrefs().hold).toEqual({ on: true, bpm: 130 });
  });
});
