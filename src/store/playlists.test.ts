import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Track } from '@/types';
import {
  addToPlaylist,
  createPlaylist,
  deletePlaylist,
  loadPlaylists,
  moveInPlaylist,
  NO_PLAYLISTS,
  parsePlaylists,
  type PlaylistState,
  playlistTracks,
  removeFromPlaylist,
  renamePlaylist,
  savePlaylists,
  setAutoPlaylist,
} from './playlists';

const state = (tracks: string[] = [], autoId: string | null = null): PlaylistState => ({ playlists: [{ id: 'p', name: 'Disco', tracks }], autoId });
const keys = (s: PlaylistState) => s.playlists[0].tracks;

describe('playlists', () => {
  it('names new ones with the first free number and takes tracks along once', () => {
    let s = createPlaylist(NO_PLAYLISTS, 'a', ['x', 'x', 'y']);
    s = createPlaylist(s, 'b');
    s = createPlaylist(deletePlaylist(s, 'a'), 'c');
    expect(s.playlists.map((p) => p.name)).toEqual(['Playlist 2', 'Playlist 1']);
    expect(createPlaylist(NO_PLAYLISTS, 'a', ['x', 'x', 'y']).playlists[0].tracks).toEqual(['x', 'y']);
  });

  it('renames, but not to nothing', () => {
    expect(renamePlaylist(state(), 'p', '  Techno ').playlists[0].name).toBe('Techno');
    const s = state();
    expect(renamePlaylist(s, 'p', '   ')).toBe(s);
  });

  it('adds each track once, at the end, and removes it', () => {
    const s = addToPlaylist(state(['x']), 'p', ['y', 'x', 'y', 'z']);
    expect(keys(s)).toEqual(['x', 'y', 'z']);
    expect(addToPlaylist(s, 'p', ['x'])).toBe(s);
    expect(keys(removeFromPlaylist(s, 'p', 'y'))).toEqual(['x', 'z']);
  });

  it('moves a track before another, or last', () => {
    const s = state(['a', 'b', 'c', 'd']);
    expect(keys(moveInPlaylist(s, 'p', 'd', 'b'))).toEqual(['a', 'd', 'b', 'c']);
    expect(keys(moveInPlaylist(s, 'p', 'a', 'c'))).toEqual(['b', 'a', 'c', 'd']);
    expect(keys(moveInPlaylist(s, 'p', 'a', null))).toEqual(['b', 'c', 'd', 'a']);
    // Dropped where it already is, or a track that isn't in the list: nothing changes.
    expect(moveInPlaylist(s, 'p', 'a', 'b')).toBe(s);
    expect(moveInPlaylist(s, 'p', 'x', 'b')).toBe(s);
  });

  it('gives Auto back the collection when its playlist is deleted', () => {
    const s = setAutoPlaylist(state(['a']), 'p');
    expect(s.autoId).toBe('p');
    expect(deletePlaylist(s, 'p')).toEqual({ playlists: [], autoId: null });
    expect(setAutoPlaylist(s, 'gone')).toBe(s);
  });

  it('lists its tracks in its own order, by file, without the ones that are gone', () => {
    const track = (id: string, filePath: string) => ({ id, filePath, fileName: filePath }) as Track;
    const library = [track('1', '/a.mp3'), track('2', '/b.mp3'), track('3', '/c.mp3')];
    const found = playlistTracks({ id: 'p', name: '', tracks: ['/c.mp3', '/gone.mp3', '/a.mp3'] }, library);
    expect(found.map((t) => t.id)).toEqual(['3', '1']);
  });

  it('reads saved playlists back, dropping what is broken', () => {
    const good = { id: 'p', name: 'Disco', tracks: ['a'] };
    expect(parsePlaylists({ playlists: [good, null, { id: 'q' }, good], autoId: 'q' })).toEqual({ playlists: [good], autoId: null });
    for (const junk of [null, undefined, 'x', [], {}]) expect(parsePlaylists(junk)).toBeNull();
  });
});

describe('storage', () => {
  beforeEach(() => {
    const items = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => items.set(k, v) });
    vi.stubGlobal('window', {});
    return () => vi.unstubAllGlobals();
  });

  it('keeps playlists in localStorage without the app’s file', async () => {
    expect(await loadPlaylists()).toEqual(NO_PLAYLISTS);
    savePlaylists(state(['a'], 'p'));
    expect(await loadPlaylists()).toEqual(state(['a'], 'p'));
  });

  it('prefers the file, and falls back when it is missing or fails', async () => {
    savePlaylists(state(['old']));
    const api = { playlistsLoad: vi.fn<() => Promise<unknown>>().mockResolvedValue(state(['new'])), playlistsSave: vi.fn().mockResolvedValue(true) };
    vi.stubGlobal('window', { electronAPI: api });
    expect(keys(await loadPlaylists())).toEqual(['new']);
    api.playlistsLoad.mockResolvedValue(null);
    expect(keys(await loadPlaylists())).toEqual(['old']);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    api.playlistsLoad.mockRejectedValue(new Error('No handler registered'));
    expect(keys(await loadPlaylists())).toEqual(['old']);
    savePlaylists(state(['newer']));
    expect(api.playlistsSave).toHaveBeenCalledWith(state(['newer']));
  });
});
