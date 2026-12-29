import { type CrossfaderSettings, CROSSFADER_CURVES, DEFAULT_CROSSFADER } from '@/audio/engine/crossfaderCurve';
import { defaultFx, type FxSettings, sanitizeFx } from '@/audio/engine/fx';
import { SYNC_MODES, type SyncMode } from '@/audio/engine/sync';
import { BRIDGE_STYLES, type BridgeStyle } from '@/audio/mix/bridge';
import { MIX_STYLES, type MixStyle } from '@/audio/mix/mixPoints';

/** The tempo the user holds the set at: every track plays at `bpm` while `on`. */
export interface TempoHold {
  on: boolean;
  bpm: number;
}

export const HOLD_BPM_RANGE = { min: 60, max: 200 } as const;

/** A held tempo within the range, to a tenth of a BPM; null when it isn't a number. */
export function clampHoldBpm(bpm: unknown): number | null {
  if (typeof bpm !== 'number' || !Number.isFinite(bpm)) return null;
  return Math.round(Math.min(HOLD_BPM_RANGE.max, Math.max(HOLD_BPM_RANGE.min, bpm)) * 10) / 10;
}

/** Mixer preferences that outlive a session: the crossfader law, what SYNC lines up, how automix mixes, the held tempo, how each deck's effects are set (never that they are on). */
export interface MixerPrefs {
  crossfader: CrossfaderSettings;
  syncMode: SyncMode;
  mixStyle: MixStyle;
  /** How songs that would talk over each other are joined instead; null: mixed like any other. */
  bridge: BridgeStyle | null;
  hold: TempoHold;
  fx: Record<'A' | 'B', FxSettings>;
}

export const DEFAULT_MIXER_PREFS: MixerPrefs = {
  crossfader: { ...DEFAULT_CROSSFADER },
  syncMode: 'beat',
  mixStyle: 'blend',
  bridge: 'break',
  hold: { on: false, bpm: 130 },
  fx: { A: defaultFx(), B: defaultFx() },
};

const STORAGE_KEY = 'djmix.mixerPrefs';

export function loadMixerPrefs(): MixerPrefs {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_MIXER_PREFS };
    return sanitize(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_MIXER_PREFS };
  }
}

export function saveMixerPrefs(prefs: MixerPrefs): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(sanitize(prefs)));
  } catch {
    // No storage: the preferences last for the session.
  }
}

function sanitize(value: unknown): MixerPrefs {
  const v = (value ?? {}) as Partial<MixerPrefs>;
  const curve = CROSSFADER_CURVES.some((c) => c.curve === v.crossfader?.curve)
    ? v.crossfader!.curve
    : DEFAULT_CROSSFADER.curve;
  // Preferences from before there were bridges say nothing about them: they start with the default.
  const bridge = v.bridge === null ? null : (BRIDGE_STYLES.find((b) => b.style === v.bridge)?.style ?? DEFAULT_MIXER_PREFS.bridge);
  return {
    crossfader: { curve, reverse: v.crossfader?.reverse === true },
    syncMode: SYNC_MODES.some((m) => m.mode === v.syncMode) ? (v.syncMode as SyncMode) : DEFAULT_MIXER_PREFS.syncMode,
    mixStyle: !bridge && MIX_STYLES.some((m) => m.style === v.mixStyle) ? (v.mixStyle as MixStyle) : DEFAULT_MIXER_PREFS.mixStyle,
    bridge,
    hold: { on: v.hold?.on === true, bpm: clampHoldBpm(v.hold?.bpm) ?? DEFAULT_MIXER_PREFS.hold.bpm },
    fx: { A: sanitizeFx(v.fx?.A), B: sanitizeFx(v.fx?.B) },
  };
}
