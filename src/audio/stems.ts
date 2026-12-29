import type { Track } from '@/types';
import { getAudioContext } from './decoder';
import { createFileFingerprint, fingerprintToKey } from './fileImporter';
import { getDeckAudioBuffer, setDeckParts } from './playbackEngine';
import type { DeckId } from './engine/mixGraph';
import { measureLevels, type TrackLevels } from './mix/trackLevels';

/** Stems are stored at half their level, so that none is clipped (see stemSplitter.py). */
const STORED_GAIN = 0.5;

/** How loud the parts of the split tracks on the decks are, by the audio of the track. */
const levels = new WeakMap<AudioBuffer, TrackLevels>();

/** How loud the parts of the track the deck holds are through it; undefined when it isn't split. */
export function deckLevels(deck: DeckId): TrackLevels | undefined {
  const audio = getDeckAudioBuffer(deck);
  return audio ? levels.get(audio) : undefined;
}

/** What a track's stems are filed under. */
export function stemKey(track: Track): string {
  return fingerprintToKey(createFileFingerprint(track));
}

/** Gives the deck the saved stems of the track it holds. False when it can't take them (now). */
export async function attachStems(deck: DeckId, track: Track): Promise<boolean> {
  const loaded = getDeckAudioBuffer(deck);
  const files = await window.electronAPI.stemsRead?.(stemKey(track));
  if (!loaded || !files) return false;
  const [drums, bass] = await Promise.all([files.drums, files.bass].map(decodeStem));
  if (!levels.has(loaded)) levels.set(loaded, await measureLevels(loaded, { drums, bass }, files.voice.db));
  return setDeckParts(deck, loaded, { drums, bass });
}

async function decodeStem(file: Uint8Array): Promise<AudioBuffer> {
  const stem = await getAudioContext().decodeAudioData(file.slice().buffer);
  for (let c = 0; c < stem.numberOfChannels; c++) {
    const samples = stem.getChannelData(c);
    for (let i = 0; i < samples.length; i++) samples[i] /= STORED_GAIN;
  }
  return stem;
}
