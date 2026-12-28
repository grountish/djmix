import { useEffect, useMemo, useRef, useState } from 'react';
import { v4 as uuidv4 } from 'uuid';
import {
  addToPlaylist,
  createPlaylist,
  deletePlaylist,
  loadPlaylists,
  moveInPlaylist,
  NO_PLAYLISTS,
  type PlaylistState,
  removeFromPlaylist,
  renamePlaylist,
  savePlaylists,
  setAutoPlaylist,
} from './playlists';

export interface PlaylistActions {
  /** Makes a playlist, with these tracks (`trackKey`s) in it, and returns its id. */
  create: (tracks?: string[]) => string;
  rename: (id: string, name: string) => void;
  remove: (id: string) => void;
  addTracks: (id: string, tracks: string[]) => void;
  removeTrack: (id: string, track: string) => void;
  /** Puts a track before another one, or last (null). */
  moveTrack: (id: string, track: string, before: string | null) => void;
  /** Auto keeps to this playlist; null for the whole collection. */
  setAuto: (id: string | null) => void;
}

/** The user's playlists, loaded once and saved at every change. */
export function usePlaylists(): PlaylistState & { actions: PlaylistActions } {
  const [state, setState] = useState<PlaylistState>(NO_PLAYLISTS);
  /** What storage holds; null until it has been read, so nothing overwrites it before that. */
  const stored = useRef<PlaylistState | null>(null);

  useEffect(() => {
    let current = true;
    void loadPlaylists().then((loaded) => {
      if (!current) return;
      stored.current = loaded;
      // A playlist made in the moment before this one arrived is kept.
      setState((early) => (early === NO_PLAYLISTS ? loaded : { ...loaded, playlists: [...loaded.playlists, ...early.playlists] }));
    });
    return () => {
      current = false;
    };
  }, []);

  useEffect(() => {
    if (!stored.current || stored.current === state) return;
    stored.current = state;
    savePlaylists(state);
  }, [state]);

  const actions = useMemo<PlaylistActions>(
    () => ({
      create: (tracks) => {
        const id = uuidv4();
        setState((s) => createPlaylist(s, id, tracks));
        return id;
      },
      rename: (id, name) => setState((s) => renamePlaylist(s, id, name)),
      remove: (id) => setState((s) => deletePlaylist(s, id)),
      addTracks: (id, tracks) => setState((s) => addToPlaylist(s, id, tracks)),
      removeTrack: (id, track) => setState((s) => removeFromPlaylist(s, id, track)),
      moveTrack: (id, track, before) => setState((s) => moveInPlaylist(s, id, track, before)),
      setAuto: (id) => setState((s) => setAutoPlaylist(s, id)),
    }),
    [],
  );
  return { ...state, actions };
}
