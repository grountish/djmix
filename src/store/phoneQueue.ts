import { effectiveAnalysis } from '@/audio/analysis/overrides';
import type { MixStyle } from '@/audio/mix/mixPoints';
import { sequencerTrackFromAnalysis, suggestNext, type TempoDirection } from '@/audio/mix/sequencer';
import type { DeckState, Track } from '@/types';
import { placeInQueue } from './queue';

/** What the phone page asks for (checked in electron/phoneRemote.cjs). */
export type PhoneCommand =
  /** Put a track between two rows of the queue; null stands for the end of it (`before`) or its start (`after`). */
  | { op: 'place'; id: string; before: string | null; after: string | null }
  | { op: 'remove'; id: string };

/** How Auto chooses, for the phone to say the same. */
export interface PhoneRules {
  /** Whether Auto would mix from one track into the other; without it, always. */
  follows?: (from: Track, to: Track) => boolean;
  /** The tracks that can come after `from`, best first. */
  rank?: (from: Track, candidates: Track[], direction: TempoDirection, style: MixStyle) => Track[];
}

/** Why Auto passes over a queued track for now. */
export type QueueNote = 'played' | 'far' | 'unready';

/** The queue after the phone's request. The queue may have moved on since the phone drew it. */
export function applyPhoneCommand(queue: string[], command: PhoneCommand): string[] {
  const { id } = command;
  if (command.op === 'remove') return queue.includes(id) ? queue.filter((other) => other !== id) : queue;
  const { before, after } = command;
  const rest = queue.filter((other) => other !== id);
  if (before === null || rest.includes(before)) return placeInQueue(queue, id, before);
  // The row below has gone, most likely onto a deck: stay behind the row above, else go first.
  const at = after === null ? 0 : rest.indexOf(after) + 1;
  return placeInQueue(queue, id, rest[at] ?? null);
}

/** The library as the phone lists it, by title. */
export function phoneLibrary(tracks: Track[]) {
  return tracks
    .map((track) => {
      const analysis = effectiveAnalysis(track);
      return {
        id: track.id,
        title: track.title || track.fileName.replace(/\.[^.]+$/, ''),
        artist: track.artist ?? '',
        bpm: analysis ? analysis.bpm.toFixed(1) : null,
        key: analysis?.key?.camelot ?? null,
        seconds: Math.round(track.duration),
        art: !!track.artwork,
      };
    })
    .sort((a, b) => a.title.localeCompare(b.title));
}

/** By tempo, key and energy. */
const rankByScore: NonNullable<PhoneRules['rank']> = (from, candidates, direction) => {
  const analysis = effectiveAnalysis(from);
  if (!analysis) return [];
  const byId = new Map(candidates.map((track) => [track.id, track]));
  const others = candidates.flatMap((track) => {
    const other = effectiveAnalysis(track);
    return other ? [sequencerTrackFromAnalysis(track.id, other)] : [];
  });
  return suggestNext(sequencerTrackFromAnalysis(from.id, analysis), others, { direction }, others.length).map(({ track }) => byId.get(track.id)!);
};

/**
 * How Auto gets through the queue: it takes the first track that can follow the one before it, so
 * one that is passed over at first may still have its turn later on. `notes` says which it won't
 * get to, `last` is the track it ends on.
 */
export function walkQueue(
  queue: Track[],
  from: Track | null,
  used: ReadonlySet<string>,
  follows?: PhoneRules['follows'],
): { notes: Record<string, QueueNote>; last: Track | null } {
  const notes: Record<string, QueueNote> = {};
  let waiting: Track[] = [];
  for (const track of queue) {
    if (used.has(track.id)) notes[track.id] = 'played';
    else if (follows && !effectiveAnalysis(track)) notes[track.id] = 'unready';
    else waiting.push(track);
  }
  if (!follows || !from) return { notes, last: waiting[waiting.length - 1] ?? from };
  let last = from;
  for (let next: Track | undefined; (next = waiting.find((track) => follows(last, track))); last = next) {
    waiting = waiting.filter((track) => track !== next);
  }
  for (const track of waiting) notes[track.id] = 'far';
  return { notes, last };
}

interface LiveInput {
  tracks: Track[];
  queue: string[];
  played: string[];
  auto: boolean;
  direction: TempoDirection;
  style: MixStyle;
  /** The deck coming in, while a mix runs. */
  incoming: 'A' | 'B' | null;
  decks: Record<'A' | 'B', Pick<DeckState, 'track' | 'loading'> & { playing: boolean }>;
}

/** What is on the decks and in the queue, and what would go well after it, for the phone. */
export function phoneLive({ tracks, queue, played, auto, direction, style, incoming, decks }: LiveInput, { follows, rank = rankByScore }: PhoneRules = {}) {
  const used = new Set(played);
  const loaded = (['A', 'B'] as const).flatMap((deck) => {
    const { track, loading, playing } = decks[deck];
    const shown = loading ?? track;
    return shown ? [{ deck, track: shown, playing: playing && !loading }] : [];
  });
  // The deck coming in last: the set goes on from there.
  const playing = loaded.filter((d) => d.playing).sort((a, b) => Number(a.deck === incoming) - Number(b.deck === incoming));
  // The track waiting on the other deck comes before anything in the queue. One that has been
  // played, or that Auto is about to replace, isn't waiting for anything.
  const waiting = loaded.filter(
    (d) => !d.playing && !used.has(d.track.id) && !(auto && follows && playing.length === 1 && !follows(playing[0].track, d.track)),
  );
  const byId = new Map(tracks.map((track) => [track.id, track]));
  const queued = queue.flatMap((id) => byId.get(id) ?? []);
  const from = (waiting[0] ?? playing[playing.length - 1])?.track ?? null;
  const taken = new Set([...played, ...playing.map((d) => d.track.id)]);
  const { notes, last } = walkQueue(queued, from, taken, follows);
  // Worth adding: not in the queue yet, nor on a deck or played, which Auto won't repeat.
  const open = tracks.filter((track) => !taken.has(track.id) && !queue.includes(track.id) && track !== last && !waiting.some((d) => d.track.id === track.id));
  return {
    auto,
    decks: [...playing, ...waiting].map((d) => ({ deck: d.deck, id: d.track.id, playing: d.playing })),
    queue: queued.map((track) => track.id),
    played,
    notes,
    best: last && effectiveAnalysis(last) ? { after: last.id, ids: rank(last, open, direction, style).map((track) => track.id) } : null,
  };
}
