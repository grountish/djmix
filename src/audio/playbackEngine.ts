import type { PlaybackMode } from '@/types';
import type { BeatClock } from './analysis/beatClock';
import type { Phrase } from './analysis/types';
import { getAudioContext } from './decoder';
import { DeckPlayer } from './engine/deckPlayer';
import type { DeckBeats } from './engine/fx';
import { getMixGraph } from './engine/liveGraph';
import { LoopController } from './engine/loop';
import { createStretchNode, STRETCH_LEAD } from './engine/stretch';
import { type DeckId, type MixGraph, partInputs } from './engine/mixGraph';
import { nextUnitOnClock, phaseSyncTarget, type SyncMaster, type SyncMode, syncStartUnit } from './engine/sync';
import { ctxTimeAt, type PlayheadAnchor, SCHEDULE_LEAD, trackTimeAt } from './engine/transport';

export type { LoopRegion } from './engine/loop';
export { LOOP_SIZES_BEATS } from './engine/loop';
export type { SyncMode } from './engine/sync';
export { SYNC_MODES } from './engine/sync';

interface DeckEngine {
  player: DeckPlayer;
  loop: LoopController;
  /** Beat grid of the loaded track (beat 0 = first downbeat), null when unknown. */
  clock: BeatClock | null;
  phrases?: Phrase[];
  onTimeUpdate?: (time: number) => void;
  onEnded?: () => void;
  animationFrameId?: number;
}

let decks: Record<DeckId, DeckEngine> | null = null;
let decksGraph: MixGraph | null = null;

function getDeck(deckId: DeckId): DeckEngine {
  const graph = getMixGraph();
  if (!decks || decksGraph !== graph) {
    decks = { A: createDeckEngine(graph, 'A'), B: createDeckEngine(graph, 'B') };
    decksGraph = graph;
  }
  return decks[deckId];
}

function createDeckEngine(graph: MixGraph, id: DeckId): DeckEngine {
  const player = new DeckPlayer(graph.ctx, graph.decks[id].input, createStretchNode, partInputs(graph, id));
  const deck: DeckEngine = { player, loop: new LoopController(player, graph.ctx), clock: null };
  deck.player.onEnded = () => {
    stopTimeTracking(deck);
    deck.onEnded?.();
  };
  return deck;
}

export async function loadAudioBufferToDeck(deckId: DeckId, audioBuffer: AudioBuffer): Promise<void> {
  stopDeck(deckId);
  const deck = getDeck(deckId);
  deck.loop.clear();
  await deck.player.load(audioBuffer);
}

/** Gives a deck the drums and the bassline of the track it holds (see DeckPlayer.setParts). */
export function setDeckParts(deckId: DeckId, track: AudioBuffer, parts: Record<'drums' | 'bass', AudioBuffer>): Promise<boolean> {
  return getDeck(deckId).player.setParts(track, parts);
}

/** The loaded track's grid and phrases: loops snap to it and sync aligns by it. */
export function setDeckGrid(deckId: DeckId, clock: BeatClock | null, phrases?: Phrase[]): void {
  const deck = getDeck(deckId);
  deck.clock = clock;
  deck.phrases = phrases;
  deck.loop.setClock(clock);
}

/** The deck's loop controls (auto-loop, in/out, halve/double, exit/reloop). */
export function getDeckLoop(deckId: DeckId): LoopController {
  return getDeck(deckId).loop;
}

/** Lead a change on the deck's current path needs to land exactly. */
function changeLead(player: DeckPlayer): number {
  return (player.isKeyLocked ? STRETCH_LEAD : SCHEDULE_LEAD) + 0.005;
}

function syncMaster(masterId: DeckId): SyncMaster | null {
  const master = getDeck(masterId);
  const anchor = master.player.getAnchor();
  if (!master.clock || !anchor) return null;
  return { clock: master.clock, anchor, phrases: master.phrases };
}

/** Where the playing deck's beats fall on the audio clock; null while it is stopped or has no grid. */
export function getDeckBeats(deckId: DeckId): DeckBeats | null {
  const deck = syncMaster(deckId);
  if (!deck) return null;
  return {
    beatAt: (time) => deck.clock.beatAt(trackTimeAt(deck.anchor, time)),
    timeOf: (beat) => ctxTimeAt(deck.anchor, deck.clock.timeOf(beat)),
  };
}

/**
 * Syncs a deck to the playing master: `rate` (the tempo match) and, beyond 'tempo' mode, a
 * jump onto the master's phase. A stopped deck only takes the rate (see `playDeckInSync`).
 * Returns false when the master isn't playing or a grid is missing.
 */
export function syncDeckPhase(deckId: DeckId, masterId: DeckId, mode: SyncMode, rate: number): boolean {
  const deck = getDeck(deckId);
  if (!deck.player.isPlaying || mode === 'tempo') {
    deck.player.setRate(rate);
    return true;
  }
  const master = syncMaster(masterId);
  if (!master || !deck.clock) {
    deck.player.setRate(rate);
    return false;
  }
  const at = getMixGraph().ctx.currentTime + changeLead(deck.player);
  const position = trackTimeAt(deck.player.getAnchor()!, at);
  const target = phaseSyncTarget(mode, master, { clock: deck.clock, trackTime: position, phrases: deck.phrases }, at);
  deck.player.scheduleJump(at, target, rate);
  return true;
}

/**
 * Starts a stopped deck in phase with the playing master: on the master's next beat (beat
 * mode) or bar line, from the position nearest the playhead that lines up. Falls back to a
 * plain start when the master isn't playing or a grid is missing.
 */
export function playDeckInSync(deckId: DeckId, masterId: DeckId, mode: SyncMode, rate: number): boolean {
  const deck = getDeck(deckId);
  if (deck.player.isPlaying) return false;
  deck.player.setRate(rate);
  const master = mode === 'tempo' ? null : syncMaster(masterId);
  if (!master || !deck.clock) return playDeck(deckId);
  const now = getMixGraph().ctx.currentTime;
  const start = nextUnitOnClock(master, syncStartUnit(mode), now, changeLead(deck.player));
  const follower = { clock: deck.clock, trackTime: deck.player.currentTime(), phrases: deck.phrases };
  deck.player.seek(Math.max(0, phaseSyncTarget(mode, master, follower, start.ctxTime)));
  return playDeck(deckId, start.ctxTime);
}

/** Starts the deck at audio-clock time `when` (default: now). */
export function playDeck(deckId: DeckId, when?: number): boolean {
  const deck = getDeck(deckId);
  const ctx = getAudioContext();
  if (ctx.state === 'suspended') {
    ctx.resume();
  }

  const started = deck.player.play(when);
  if (started) {
    startTimeTracking(deck);
  }
  return started;
}

export function pauseDeck(deckId: DeckId): void {
  const deck = getDeck(deckId);
  deck.player.pause();
  stopTimeTracking(deck);
}

export function stopDeck(deckId: DeckId): void {
  const deck = getDeck(deckId);
  deck.player.stop();
  stopTimeTracking(deck);
}

export function seekDeck(deckId: DeckId, time: number): void {
  getDeck(deckId).player.seek(time);
}

export function setDeckPlaybackRate(deckId: DeckId, rate: number): void {
  getDeck(deckId).player.setRate(rate);
}

/** 'stretch' keeps the key while the tempo changes (key lock); 'rate' works like vinyl. */
export function setDeckPlaybackMode(deckId: DeckId, mode: PlaybackMode): void {
  getDeck(deckId).player.setKeyLock(mode === 'stretch');
}

/** Pitch shift in semitones; applies while key lock is on. */
export function setDeckSemitones(deckId: DeckId, semitones: number): void {
  getDeck(deckId).player.setSemitones(semitones);
}

export function getDeckCurrentTime(deckId: DeckId): number {
  return getDeck(deckId).player.currentTime();
}

export function getDeckDuration(deckId: DeckId): number {
  return getDeck(deckId).player.duration;
}

/** The deck's player, for code that schedules it directly (automix). */
export function getDeckPlayer(deckId: DeckId): DeckPlayer {
  return getDeck(deckId).player;
}

/** Keeps UI time updates running for a deck started outside playDeck(). */
export function trackDeckTime(deckId: DeckId): void {
  startTimeTracking(getDeck(deckId));
}

/** Where the deck's playhead sits on the audio clock; null when stopped. */
export function getDeckAnchor(deckId: DeckId): PlayheadAnchor | null {
  return getDeck(deckId).player.getAnchor();
}

export function setDeckTimeUpdateCallback(deckId: DeckId, callback: (time: number) => void): void {
  getDeck(deckId).onTimeUpdate = callback;
}

export function setDeckEndedCallback(deckId: DeckId, callback: () => void): void {
  getDeck(deckId).onEnded = callback;
}

// UI refresh only; audio timing never depends on animation frames.
function startTimeTracking(deck: DeckEngine): void {
  stopTimeTracking(deck);

  const tick = () => {
    if (deck.player.isPlaying) {
      deck.onTimeUpdate?.(deck.player.currentTime());
      deck.animationFrameId = requestAnimationFrame(tick);
    }
  };

  deck.animationFrameId = requestAnimationFrame(tick);
}

function stopTimeTracking(deck: DeckEngine): void {
  if (deck.animationFrameId) {
    cancelAnimationFrame(deck.animationFrameId);
    deck.animationFrameId = undefined;
  }
}

export function calculateTempoRatio(sourceBpm: number, targetBpm: number): number {
  return targetBpm / sourceBpm;
}

export function syncDeckToTargetBpm(deckId: DeckId, sourceBpm: number, targetBpm: number): void {
  setDeckPlaybackRate(deckId, calculateTempoRatio(sourceBpm, targetBpm));
}

export function getDeckAudioBuffer(deckId: DeckId): AudioBuffer | null {
  return getDeck(deckId).player.audioBuffer;
}

// Check if the deck engine is actually playing (ignoring React state)
export function isDeckEnginePlaying(deckId: DeckId): boolean {
  return getDeck(deckId).player.isPlaying;
}

// Stop output, keeping the playhead position
export function forceStopDeck(deckId: DeckId): void {
  pauseDeck(deckId);
}
