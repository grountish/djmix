import type { TrackPart } from '../engine/mixGraph';
import type { BridgeStyle } from './bridge';
import type { TransitionPlan } from './planner';
import type { Lane } from './templates';

/**
 * A lane of one part of a split track: how loud all of it is ('fader', a gain; LOW compensation may
 * lift it above 1), or its low band ('low', dB).
 */
export interface PartLane extends Lane {
  part: TrackPart;
  control: 'fader' | 'low';
}

/** A plan between two decks that play their tracks in parts, with what those allow added to it. */
export type SplitPlan = TransitionPlan & {
  /** Only the drums overlap (see bridgePlan). */
  bridge?: BridgeStyle;
  /** What moves on one part only. The LOW lanes among `lanes` then leave the basslines alone. */
  partLanes?: PartLane[];
  /** Overlap bar where the kicks swap, when that isn't with the basslines on `bassSwapBar`. */
  kickSwapBar?: number;
  /** Overlap bar on which the outgoing track stops, its last beat ringing on in an echo. */
  echoOutBar?: number;
  /** How much later on the grid the incoming drums play than the outgoing ones; made up for. */
  incomingLagBeats?: number;
};
