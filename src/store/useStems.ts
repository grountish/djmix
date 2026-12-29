import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DeckState, Track } from '@/types';
import { attachStems, stemKey } from '@/audio/stems';
import { getDeckAudioBuffer } from '@/audio/playbackEngine';
import { useApp } from './AppContext';
import { nextToSplit } from './splitOrder';

export interface StemProgress {
  done: number;
  total: number;
  paused: boolean;
  /** Pauses after the track being split, or goes on. */
  toggle: () => void;
}

const PAUSED_KEY = 'djmix.stems.paused';
/** The splitter ending by itself this often in a row means it doesn't run here: no more tries. */
const MAX_STOPS = 3;

/**
 * Splits every track of the library into drums, bassline and the rest, one at a time in the
 * background, and gives each deck the parts of its track: Auto then overlaps only the drums of
 * two songs, or swaps only their basslines (see bridge.ts and bassSwap.ts).
 * Null when there is nothing to show: all done, or this computer isn't set up for it
 * (`npm run stems:setup`).
 */
export function useStems(): StemProgress | null {
  const { state } = useApp();
  const { tracks, queue, deckA, deckB } = state;
  const [ready, setReady] = useState(false);
  /** Keys looked up on disk so far, and whether the track is split. */
  const [known, setKnown] = useState<ReadonlyMap<string, boolean>>(new Map());
  const keys = useMemo(() => tracks.map(stemKey), [tracks]);
  const [paused, setPaused] = useState(() => localStorage.getItem(PAUSED_KEY) === 'yes');

  useEffect(() => {
    void window.electronAPI?.stemsReady?.().then(setReady);
  }, []);

  useEffect(() => {
    const unknown = keys.filter((key) => !known.has(key));
    if (!ready || unknown.length === 0) return;
    let current = true;
    void window.electronAPI.stemsHave!(unknown).then((have) => {
      const split = new Set(have);
      if (current) setKnown((before) => new Map([...before, ...unknown.map((key) => [key, split.has(key)] as const)]));
    });
    return () => {
      current = false;
    };
  }, [ready, keys, known]);

  const failed = useRef(new Set<string>());
  const stops = useRef(0);
  const [busy, setBusy] = useState(false);
  const next = useMemo(() => {
    const wants = (track: Track) => known.get(stemKey(track)) === false && !failed.current.has(stemKey(track));
    return ready && !paused && stops.current < MAX_STOPS ? nextToSplit(tracks, [deckA.track, deckB.track], queue, wants) : undefined;
    // `busy` too: a failure changes only the refs.
  }, [ready, paused, busy, known, tracks, queue, deckA.track, deckB.track]);

  useEffect(() => {
    if (!next || busy) return;
    const key = stemKey(next);
    setBusy(true);
    void window.electronAPI.stemsSplit!(key, next.filePath)
      .then(({ ok, stopped }) => {
        stops.current = stopped ? stops.current + 1 : 0;
        if (ok) setKnown((before) => new Map(before).set(key, true));
        else if (!stopped) failed.current.add(key);
      })
      .finally(() => setBusy(false));
  }, [next, busy]);

  useDeckStems('A', deckA, known);
  useDeckStems('B', deckB, known);

  const toggle = useCallback(() => {
    setPaused((before) => {
      localStorage.setItem(PAUSED_KEY, before ? 'no' : 'yes');
      return !before;
    });
  }, []);

  const done = useMemo(() => keys.filter((key) => known.get(key)).length, [keys, known]);
  const left = keys.some((key) => known.get(key) === false && !failed.current.has(key));
  if (!ready || !left || stops.current >= MAX_STOPS) return null;
  return { done, total: keys.length, paused, toggle };
}

/** Hands the deck its track's parts once both are there; while it plays stretched, once it stops. */
function useDeckStems(id: 'A' | 'B', deck: DeckState, known: ReadonlyMap<string, boolean>): void {
  const attached = useRef<AudioBuffer | null>(null);
  const { track, loading } = deck;
  const { isPlaying } = deck.playback;
  const split = !!track && known.get(stemKey(track)) === true;
  useEffect(() => {
    const audio = getDeckAudioBuffer(id);
    if (!track || loading || !split || !audio || attached.current === audio) return;
    attachStems(id, track)
      .then((ok) => {
        if (ok) attached.current = audio;
      })
      .catch((error) => console.error('Stems unavailable:', error));
  }, [id, track, loading, split, isPlaying]);
}
