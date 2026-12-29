import type { Track } from '@/types';

/** The next track to split: the decks' first, then the queue in its order, then the library. */
export function nextToSplit(
  tracks: readonly Track[],
  onDecks: readonly (Track | null)[],
  queue: readonly string[],
  wants: (track: Track) => boolean,
): Track | undefined {
  const queued = queue.map((id) => tracks.find((track) => track.id === id));
  return [...onDecks, ...queued, ...tracks].find((track): track is Track => !!track && wants(track));
}
