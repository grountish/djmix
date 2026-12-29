import type { CrossfaderSettings } from './engine/crossfaderCurve';
import {
  alignFx,
  defaultFx,
  EARLY_SECONDS,
  endLeave,
  FX_TAIL_SECONDS,
  FX_TYPES,
  type FxSettings,
  type FxType,
  type FxUnit,
  hasRunningCycle,
  restFx,
  scheduleLeave,
  setFx,
  setFxTempo,
} from './engine/fx';
import { getMixGraph } from './engine/liveGraph';
import { type DeckId, getChannelFx, setCrossfaderCurve as setGraphCrossfaderCurve } from './engine/mixGraph';
import { getDeckBeats } from './playbackEngine';

export type { CrossfaderCurve, CrossfaderSettings } from './engine/crossfaderCurve';
export { CROSSFADER_CURVES, DEFAULT_CROSSFADER } from './engine/crossfaderCurve';
export type { FxSettings, FxType, FxUnit } from './engine/fx';
export { defaultFx, FX_TYPES } from './engine/fx';

const DECKS: DeckId[] = ['A', 'B'];

/** Each deck's settings: the ones to change, however far the UI is behind. */
const current: Record<DeckId, FxSettings> = { A: defaultFx(), B: defaultFx() };

/** Puts a deck's effects at `settings` (the saved ones, at the start). */
export function restoreDeckFx(deckId: DeckId, settings: FxSettings): void {
  current[deckId] = settings;
  setFx(getChannelFx(getMixGraph(), deckId), settings, getDeckBeats(deckId));
  restLater(deckId);
}

const resting: Partial<Record<DeckId, ReturnType<typeof setTimeout>>> = {};

/** Once the deck's effects have been left alone for longer than any tail, the ones that are off stop costing anything. */
function restLater(deckId: DeckId): void {
  clearTimeout(resting[deckId]);
  resting[deckId] = setTimeout(() => {
    const fx = getMixGraph().decks[deckId].fx;
    if (fx) restFx(fx);
  }, FX_TAIL_SECONDS * 1000);
}

/** Changes one effect of a deck, in time with its beat; returns all the deck's settings. */
export function setDeckFx(deckId: DeckId, type: FxType, patch: Partial<FxUnit>): FxSettings {
  const settings = current[deckId];
  restoreDeckFx(deckId, { ...settings, [type]: { ...settings[type], ...patch } });
  keepCyclesAligned();
  return current[deckId];
}

/** Switches a deck's effects off, automix's echo-out included; their tails ring out. */
export function releaseDeckFx(deckId: DeckId): FxSettings {
  const settings = current[deckId];
  if (FX_TYPES.some(({ type }) => settings[type].on)) {
    restoreDeckFx(deckId, Object.fromEntries(FX_TYPES.map(({ type }) => [type, { ...settings[type], on: false }])) as FxSettings);
  } else {
    restLater(deckId);
  }
  return current[deckId];
}

/** The deck's playing tempo (track BPM × rate), for beat-synced effects. */
export function setDeckFxTempo(deckId: DeckId, bpm: number): void {
  setFxTempo(getChannelFx(getMixGraph(), deckId), bpm);
}

/** Lead the audio thread needs for a cut to land where it was scheduled. */
const LEAVE_LEAD = 0.03;

/**
 * Takes the deck out in an echo on its next beat (or line of `unitBeats` beats), at least
 * `lead` seconds from now. Returns the clock time of that beat: from then on the deck itself is
 * silent and can be stopped, and its last beat is over by `until`.
 */
export function leaveDeck(deckId: DeckId, unitBeats: number, lead = LEAVE_LEAD): { at: number; until: number } {
  const graph = getMixGraph();
  const fx = getChannelFx(graph, deckId);
  const earliest = graph.ctx.currentTime + Math.max(lead, LEAVE_LEAD) + EARLY_SECONDS;
  const beats = getDeckBeats(deckId);
  const at = beats ? beats.timeOf(Math.ceil(beats.beatAt(earliest) / unitBeats - 1e-6) * unitBeats) : earliest;
  const until = scheduleLeave(fx, at - EARLY_SECONDS);
  restLater(deckId);
  return { at, until };
}

/** Gives the deck its channel back: once it has stopped, or to take the move back. */
export function endDeckLeave(deckId: DeckId): void {
  endLeave(getChannelFx(getMixGraph(), deckId));
}

const ALIGN_INTERVAL_MS = 100;
let aligner: ReturnType<typeof setInterval> | null = null;

/** While a gate or a sweep runs, keeps it on the deck's beats through seeks, loops and jumps. */
function keepCyclesAligned(): void {
  const running = () => DECKS.filter((id) => hasRunningCycle(getChannelFx(getMixGraph(), id)));
  if (aligner || running().length === 0) return;
  aligner = setInterval(() => {
    const decks = running();
    for (const id of decks) {
      const beats = getDeckBeats(id);
      if (beats) alignFx(getChannelFx(getMixGraph(), id), beats);
    }
    if (decks.length === 0 && aligner) {
      clearInterval(aligner);
      aligner = null;
    }
  }, ALIGN_INTERVAL_MS);
}

/** The crossfader law (smooth / sharp / linear, reversed or not); automix sweeps follow it too. */
export function setCrossfaderCurve(settings: CrossfaderSettings): void {
  setGraphCrossfaderCurve(getMixGraph(), settings);
}
