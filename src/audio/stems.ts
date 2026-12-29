import type { Track } from '@/types';
import { getAudioContext } from './decoder';
import { createFileFingerprint, fingerprintToKey } from './fileImporter';
import { getDeckAudioBuffer, setDeckBass } from './playbackEngine';
import type { DeckId } from './engine/mixGraph';
import { type Bassline, measureBassline } from './mix/bassSwap';

/** Basslines are stored at half their level, so that none is clipped (see stemSplitter.py). */
const STORED_GAIN = 0.5;

/** Where the basslines handed to the decks play, by the audio of their track. */
const basslines = new WeakMap<AudioBuffer, Bassline>();

/** Where the bassline plays in the track the deck holds; undefined when it isn't split. */
export function deckBassline(deck: DeckId): Bassline | undefined {
  const audio = getDeckAudioBuffer(deck);
  return audio ? basslines.get(audio) : undefined;
}

/** What a track's bassline is filed under. */
export function stemKey(track: Track): string {
  return fingerprintToKey(createFileFingerprint(track));
}

/** Gives the deck the saved bassline of the track it holds. False when it can't take it (now). */
export async function attachBassline(deck: DeckId, track: Track): Promise<boolean> {
  const loaded = getDeckAudioBuffer(deck);
  const file = await window.electronAPI.stemsRead?.(stemKey(track));
  if (!loaded || !file) return false;
  const bass = await getAudioContext().decodeAudioData(file.slice().buffer);
  for (let c = 0; c < bass.numberOfChannels; c++) {
    const samples = bass.getChannelData(c);
    for (let i = 0; i < samples.length; i++) samples[i] /= STORED_GAIN;
  }
  basslines.set(loaded, measureBassline(bass));
  return setDeckBass(deck, loaded, bass);
}
