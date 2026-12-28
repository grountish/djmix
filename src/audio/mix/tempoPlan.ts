export interface TempoPolicy {
  /** Furthest a track may play from its own tempo, as a ratio (0.1 = ±10%). */
  maxDeviation: number;
  /** Tempo change per bar during ramps (0.005 = 0.5% per bar), slow enough not to be noticed. */
  rampPerBar: number;
  /** Below this gap only the incoming track adjusts. */
  smallGap: number;
}

/**
 * Furthest a held tempo (see planTempo) takes a track from its own. Wider than the planner's own
 * `maxDeviation`: the user asked for this tempo, and is warned past that.
 */
export const MAX_HOLD_DEVIATION = 0.25;

/** Rate that plays a track of `bpm` at the held tempo; null when it is too far from its own. */
export function holdRate(bpm: number, holdBpm: number): number | null {
  const rate = holdBpm / bpm;
  return rate >= 1 - MAX_HOLD_DEVIATION && rate <= 1 + MAX_HOLD_DEVIATION ? rate : null;
}

export const DEFAULT_TEMPO_POLICY: TempoPolicy = {
  maxDeviation: 0.1,
  rampPerBar: 0.005,
  smallGap: 0.02,
};

export interface TempoPlan {
  /** False when the tempos are too far apart to blend; the transition becomes a cut. */
  canBlend: boolean;
  /** Tempo both tracks play at while they overlap. */
  meetBpm: number;
  /** Playback rates (relative to each track's own tempo) during the overlap. */
  outgoingRate: number;
  incomingRate: number;
  /** Rate the incoming track is left playing at: 1 (its own tempo), or the held tempo's. */
  incomingFinalRate: number;
  /** Bars the outgoing track ramps over from its current rate (see outgoingRampStartBar). */
  outgoingRampBars: number;
  /** Bars the incoming track ramps over, after the overlap, to its final rate. */
  incomingRampBars: number;
}

/**
 * Native-first tempo plan: both tracks meet halfway (geometric mean), each within the allowed
 * deviation, so neither strays far from its own tempo. Small gaps are absorbed by the incoming
 * track alone.
 *
 * With `holdBpm` (the user's own tempo for the set) both tracks play at that tempo instead, and
 * the incoming one stays there after the mix.
 */
export function planTempo(
  outgoingBpm: number,
  outgoingCurrentRate: number,
  incomingBpm: number,
  policy: TempoPolicy = DEFAULT_TEMPO_POLICY,
  holdBpm?: number | null,
): TempoPlan {
  const gap = Math.abs(Math.log(incomingBpm / outgoingBpm));
  const rampBars = (from: number, to: number) =>
    Math.max(0, Math.ceil(Math.abs(Math.log(to / from)) / Math.log(1 + policy.rampPerBar) - 1e-9));

  // Too far apart to blend: the outgoing track stays as it is, the incoming one plays at its own
  // tempo (or the held one, when only the outgoing track is out of its reach).
  const cut = (incomingRate: number): TempoPlan => ({
    canBlend: false,
    meetBpm: outgoingBpm * outgoingCurrentRate,
    outgoingRate: outgoingCurrentRate,
    incomingRate,
    incomingFinalRate: incomingRate,
    outgoingRampBars: 0,
    incomingRampBars: 0,
  });

  if (holdBpm) {
    const outgoingRate = holdRate(outgoingBpm, holdBpm);
    const incomingRate = holdRate(incomingBpm, holdBpm);
    if (outgoingRate === null || incomingRate === null) return cut(incomingRate ?? 1);
    return {
      canBlend: true,
      meetBpm: holdBpm,
      outgoingRate,
      incomingRate,
      incomingFinalRate: incomingRate,
      outgoingRampBars: rampBars(outgoingCurrentRate, outgoingRate),
      incomingRampBars: 0,
    };
  }

  let meetBpm: number;
  if (gap <= Math.log(1 + policy.smallGap)) {
    meetBpm = outgoingBpm * outgoingCurrentRate;
  } else {
    const low = Math.max(outgoingBpm, incomingBpm) * (1 - policy.maxDeviation);
    const high = Math.min(outgoingBpm, incomingBpm) * (1 + policy.maxDeviation);
    if (low > high) return cut(1);
    meetBpm = Math.min(high, Math.max(low, Math.sqrt(outgoingBpm * incomingBpm)));
  }

  const outgoingRate = meetBpm / outgoingBpm;
  const incomingRate = meetBpm / incomingBpm;
  return {
    canBlend: true,
    meetBpm,
    outgoingRate,
    incomingRate,
    incomingFinalRate: 1,
    outgoingRampBars: rampBars(outgoingCurrentRate, outgoingRate),
    incomingRampBars: rampBars(incomingRate, 1),
  };
}
