import { effectiveAnalysis } from '@/audio/analysis/overrides';
import type { DeckState, Track } from '@/types';
import { placeInQueue } from './queue';

/** What the phone page asks for (checked in electron/phoneRemote.cjs). */
export type PhoneCommand =
  /** Put a track between two rows of the queue; null stands for the end of it (`before`) or its start (`after`). */
  | { op: 'place'; id: string; before: string | null; after: string | null }
  | { op: 'remove'; id: string };

/** Whether Auto would mix from one track into the other. */
export type Follows = (from: Track, to: Track) => boolean;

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

/**
 * The queued tracks Auto won't get to: it takes the first one that can follow the track before it,
 * so one that is passed over at first may still have its turn later on.
 */
export function queueNotes(queue: Track[], from: Track | null, used: ReadonlySet<string>, follows?: Follows): Record<string, QueueNote> {
  const notes: Record<string, QueueNote> = {};
  let waiting: Track[] = [];
  for (const track of queue) {
    if (used.has(track.id)) notes[track.id] = 'played';
    else if (follows && !effectiveAnalysis(track)) notes[track.id] = 'unready';
    else waiting.push(track);
  }
  if (!follows || !from) return notes;
  for (let last = from; ; ) {
    const next = waiting.find((track) => follows(last, track));
    if (!next) break;
    waiting = waiting.filter((track) => track !== next);
    last = next;
  }
  for (const track of waiting) notes[track.id] = 'far';
  return notes;
}

interface LiveInput {
  tracks: Track[];
  queue: string[];
  played: string[];
  auto: boolean;
  decks: Record<'A' | 'B', Pick<DeckState, 'track' | 'loading'> & { playing: boolean }>;
}

/** What is on the decks and in the queue, for the phone. */
export function phoneLive({ tracks, queue, played, auto, decks }: LiveInput, follows?: Follows) {
  const used = new Set(played);
  const loaded = (['A', 'B'] as const).flatMap((deck) => {
    const { track, loading, playing } = decks[deck];
    const shown = loading ?? track;
    return shown ? [{ deck, track: shown, playing: playing && !loading }] : [];
  });
  const playing = loaded.filter((d) => d.playing);
  // The track waiting on the other deck comes before anything in the queue. One that has been
  // played, or that Auto is about to replace, isn't waiting for anything.
  const waiting = loaded.filter(
    (d) => !d.playing && !used.has(d.track.id) && !(auto && follows && playing.length === 1 && !follows(playing[0].track, d.track)),
  );
  const byId = new Map(tracks.map((track) => [track.id, track]));
  const queued = queue.flatMap((id) => byId.get(id) ?? []);
  const from = (waiting[0] ?? playing[playing.length - 1])?.track ?? null;
  return {
    auto,
    decks: [...playing, ...waiting].map((d) => ({ deck: d.deck, id: d.track.id, playing: d.playing })),
    queue: queued.map((track) => track.id),
    played,
    notes: queueNotes(queued, from, new Set([...played, ...playing.map((d) => d.track.id)]), follows),
  };
}
