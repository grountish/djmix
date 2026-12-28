import type { Track } from '@/types';
import { trackKey } from './library';

/**
 * A named list of library tracks in the user's own order. Tracks are kept by file (`trackKey`),
 * not by id, so a playlist still holds when the library is rebuilt or a file imported again.
 */
export interface Playlist {
  id: string;
  name: string;
  tracks: string[];
}

export interface PlaylistState {
  playlists: Playlist[];
  /** The playlist Auto picks its next tracks from; null for the whole collection. */
  autoId: string | null;
}

export const NO_PLAYLISTS: PlaylistState = { playlists: [], autoId: null };

/** "Playlist 1", or the first number that is free. */
export function freeName(playlists: Playlist[]): string {
  const taken = new Set(playlists.map((p) => p.name));
  let n = 1;
  while (taken.has(`Playlist ${n}`)) n++;
  return `Playlist ${n}`;
}

export function createPlaylist(state: PlaylistState, id: string, tracks: string[] = []): PlaylistState {
  return { ...state, playlists: [...state.playlists, { id, name: freeName(state.playlists), tracks: [...new Set(tracks)] }] };
}

function change(state: PlaylistState, id: string, edit: (playlist: Playlist) => Playlist): PlaylistState {
  let changed = false;
  const playlists = state.playlists.map((playlist) => {
    if (playlist.id !== id) return playlist;
    const next = edit(playlist);
    changed ||= next !== playlist;
    return next;
  });
  return changed ? { ...state, playlists } : state;
}

/** A blank name keeps the old one. */
export function renamePlaylist(state: PlaylistState, id: string, name: string): PlaylistState {
  const trimmed = name.trim();
  return change(state, id, (p) => (trimmed && trimmed !== p.name ? { ...p, name: trimmed } : p));
}

/** Only the list goes; its tracks stay in the collection. */
export function deletePlaylist(state: PlaylistState, id: string): PlaylistState {
  if (!state.playlists.some((p) => p.id === id)) return state;
  return { playlists: state.playlists.filter((p) => p.id !== id), autoId: state.autoId === id ? null : state.autoId };
}

/** Appends the tracks the playlist doesn't hold yet. */
export function addToPlaylist(state: PlaylistState, id: string, keys: string[]): PlaylistState {
  return change(state, id, (p) => {
    const added = [...new Set(keys)].filter((key) => !p.tracks.includes(key));
    return added.length > 0 ? { ...p, tracks: [...p.tracks, ...added] } : p;
  });
}

export function removeFromPlaylist(state: PlaylistState, id: string, key: string): PlaylistState {
  return change(state, id, (p) => (p.tracks.includes(key) ? { ...p, tracks: p.tracks.filter((k) => k !== key) } : p));
}

/** Puts a track right before `before`, or last when that is null. */
export function moveInPlaylist(state: PlaylistState, id: string, key: string, before: string | null): PlaylistState {
  return change(state, id, (p) => {
    if (key === before || !p.tracks.includes(key)) return p;
    const rest = p.tracks.filter((k) => k !== key);
    const at = before === null ? rest.length : rest.indexOf(before);
    if (at < 0) return p;
    const tracks = [...rest.slice(0, at), key, ...rest.slice(at)];
    return tracks.every((k, i) => k === p.tracks[i]) ? p : { ...p, tracks };
  });
}

export function setAutoPlaylist(state: PlaylistState, id: string | null): PlaylistState {
  if (id !== null && !state.playlists.some((p) => p.id === id)) return state;
  return id === state.autoId ? state : { ...state, autoId: id };
}

/** The playlist's tracks in its order, without the ones the library doesn't have (their file is gone). */
export function playlistTracks(playlist: Playlist, tracks: Track[]): Track[] {
  const byKey = new Map(tracks.map((track) => [trackKey(track), track]));
  return playlist.tracks.flatMap((key) => byKey.get(key) ?? []);
}

/** Saved playlists as read back: whatever is not a playlist is dropped. Null when it is no such file at all. */
export function parsePlaylists(value: unknown): PlaylistState | null {
  const saved = value as { playlists?: unknown; autoId?: unknown } | null;
  if (!saved || !Array.isArray(saved.playlists)) return null;
  const seen = new Set<string>();
  const playlists = (saved.playlists as Partial<Playlist>[]).flatMap((p): Playlist[] => {
    if (!p || typeof p.id !== 'string' || typeof p.name !== 'string' || !Array.isArray(p.tracks) || seen.has(p.id)) return [];
    seen.add(p.id);
    return [{ id: p.id, name: p.name, tracks: [...new Set(p.tracks.filter((key) => typeof key === 'string'))] }];
  });
  return { playlists, autoId: typeof saved.autoId === 'string' && seen.has(saved.autoId) ? saved.autoId : null };
}

const STORAGE_KEY = 'djmix.playlists';

/**
 * Playlists live in a file beside the track library (Electron), and always in localStorage too:
 * the only copy in a browser, or while the main process predates the file, and the spare one if
 * the file can't be read.
 */
export async function loadPlaylists(): Promise<PlaylistState> {
  try {
    const saved = parsePlaylists(await window.electronAPI?.playlistsLoad?.());
    if (saved) return saved;
  } catch (error) {
    console.warn('Playlists file unavailable:', error);
  }
  try {
    return parsePlaylists(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null')) ?? NO_PLAYLISTS;
  } catch {
    return NO_PLAYLISTS;
  }
}

export function savePlaylists(state: PlaylistState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (error) {
    console.error('Failed to save playlists to localStorage:', error);
  }
  window.electronAPI?.playlistsSave?.(state).catch((error) => console.warn('Playlists file not saved:', error));
}
