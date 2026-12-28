import { useState, type DragEvent } from 'react';
import type { Playlist } from '@/store/playlists';
import { TRACK_DRAG_TYPE } from './Deck';

interface PlaylistTreeProps {
  playlists: Playlist[];
  /** Tracks each playlist shows: files that are gone don't count. */
  counts: ReadonlyMap<string, number>;
  openId: string | null;
  autoId: string | null;
  /** The playlist whose name is being typed. */
  renamingId: string | null;
  onOpen: (id: string) => void;
  onCreate: () => void;
  onStartRename: (id: string | null) => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
  onDropTrack: (id: string, trackId: string) => void;
}

/** The sidebar's playlists: open, make, rename (double-click) and delete them, and drop tracks on them. */
export function PlaylistTree({
  playlists,
  counts,
  openId,
  autoId,
  renamingId,
  onOpen,
  onCreate,
  onStartRename,
  onRename,
  onDelete,
  onDropTrack,
}: PlaylistTreeProps) {
  /** Asked once more in place: a dialog box would hold up the page, and a running mix with it. */
  const [confirming, setConfirming] = useState<string | null>(null);
  const [dropOn, setDropOn] = useState<string | null>(null);

  const onDragOver = (e: DragEvent, id: string) => {
    if (!e.dataTransfer.types.includes(TRACK_DRAG_TYPE)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (dropOn !== id) setDropOn(id);
  };
  const onDrop = (e: DragEvent, id: string) => {
    const trackId = e.dataTransfer.getData(TRACK_DRAG_TYPE);
    setDropOn(null);
    if (!trackId) return;
    e.preventDefault();
    onDropTrack(id, trackId);
  };

  return (
    <div className="playlists">
      <div className="playlists-head">
        <span>Playlists</span>
        <button className="playlists-new" onClick={onCreate} title="New playlist" aria-label="New playlist">
          +
        </button>
      </div>
      <div className="playlists-list">
        {playlists.length === 0 && (
          <button className="playlists-hint" onClick={onCreate}>
            Make your first playlist
          </button>
        )}
        {playlists.map(({ id, name }) =>
          renamingId === id ? (
            <input
              key={id}
              type="text"
              className="playlist-name"
              aria-label="Playlist name"
              defaultValue={name}
              autoFocus
              onFocus={(e) => e.target.select()}
              onBlur={(e) => {
                onRename(id, e.target.value);
                onStartRename(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') e.currentTarget.value = name;
                if (e.key === 'Escape' || e.key === 'Enter') e.currentTarget.blur();
              }}
            />
          ) : (
            <div
              key={id}
              className={`playlist ${openId === id ? 'active' : ''} ${dropOn === id ? 'drop' : ''}`}
              onDragOver={(e) => onDragOver(e, id)}
              onDragLeave={() => setDropOn(null)}
              onDrop={(e) => onDrop(e, id)}
              onMouseLeave={() => setConfirming(null)}>
              <button className="tree-item" onClick={() => onOpen(id)} onDoubleClick={() => onStartRename(id)} title={`${name} (double-click to rename)`}>
                <span className="tree-icon">♪</span>
                <span className="playlist-label">{name}</span>
                {autoId === id && <span className="playlist-auto">AUTO</span>}
                <span className="tree-count">{counts.get(id) ?? 0}</span>
              </button>
              {confirming === id ? (
                <button className="playlist-btn confirm" onClick={() => onDelete(id)} title="Delete the playlist; its tracks stay in the collection">
                  Delete?
                </button>
              ) : (
                <span className="playlist-btns">
                  <button className="playlist-btn" onClick={() => onStartRename(id)} title="Rename" aria-label={`Rename ${name}`}>
                    ✎
                  </button>
                  <button className="playlist-btn" onClick={() => setConfirming(id)} title="Delete the playlist" aria-label={`Delete ${name}`}>
                    ×
                  </button>
                </span>
              )}
            </div>
          ),
        )}
      </div>
    </div>
  );
}
