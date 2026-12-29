import { memo, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import type { FilterOptions, SortOption, Track } from '@/types';
import { effectiveAnalysis } from '@/audio/analysis/overrides';
import { harmonicScore } from '@/audio/mix/harmonic';
import type { TempoDirection } from '@/audio/mix/sequencer';
import { trackKey } from '@/store/library';
import { type Playlist, playlistTracks } from '@/store/playlists';
import type { PlaylistActions } from '@/store/usePlaylists';
import { loadQueuePinned, saveQueuePinned } from '@/store/queue';
import { TRACK_DRAG_TYPE, formatTime } from './Deck';
import { KeyBadge } from './KeyBadge';
import { PinIcon } from './PinIcon';
import { PlaylistTree } from './PlaylistTree';
import { QueueOrder } from './QueueOrder';
import { QueuePanel } from './QueuePanel';

type DeckId = 'A' | 'B';
type View = 'collection' | 'queue' | 'history' | 'playlist';

/** The entry of a row's playlist menu that makes a new one. */
const NEW_PLAYLIST = 'new';

interface BrowserProps {
  tracks: Track[];
  queue: string[];
  played: string[];
  loaded: Record<DeckId, string | null>;
  playing: Record<DeckId, boolean>;
  sortOption: SortOption;
  filterOptions: FilterOptions;
  /** The track to scroll to, whatever view or filter is open; a new object asks again. */
  shownTrack: { id: string } | null;
  referenceTrackId: string | null;
  direction: TempoDirection;
  autoEnabled: boolean;
  playlists: Playlist[];
  /** The playlist Auto picks from; null for the whole collection. */
  autoPlaylistId: string | null;
  playlistActions: PlaylistActions;
  canImport: boolean;
  /** Imports files into the collection, and into this playlist when one is open. */
  onImport: (playlistId: string | null) => void;
  onSortChange: (sort: SortOption) => void;
  onFilterChange: (filter: FilterOptions) => void;
  onLoad: (deck: DeckId, track: Track) => void;
  onToggleQueue: (trackId: string) => void;
  onMoveInQueue: (trackId: string, offset: number) => void;
  onPlaceInQueue: (trackId: string, before: string | null) => void;
  onSetReference: (trackId: string | null) => void;
  onDirectionChange: (direction: TempoDirection) => void;
  onSmartOrder: () => void;
}

const COLUMNS: { field: SortOption['field']; label: string; className: string }[] = [
  { field: 'title', label: 'Title', className: 'cell-title' },
  { field: 'artist', label: 'Artist', className: 'cell-artist' },
  { field: 'bpm', label: 'BPM', className: 'cell-bpm' },
  { field: 'key', label: 'Key', className: 'cell-key' },
  { field: 'duration', label: 'Time', className: 'cell-time' },
];

const bpmOf = (track: Track) => effectiveAnalysis(track)?.bpm;
const titleOf = (track: Track) => track.title || track.fileName.replace(/\.[^.]+$/, '');

/** Camelot order: 1A, 1B, 2A, … so neighbours on the wheel sit together. */
function keyOrder(track: Track): number {
  const key = effectiveAnalysis(track)?.key;
  if (!key) return 99;
  return parseInt(key.camelot) * 2 + (key.camelot.endsWith('B') ? 1 : 0);
}

function compareTracks(a: Track, b: Track, sort: SortOption): number {
  const dir = sort.direction === 'asc' ? 1 : -1;
  const text = (x: string, y: string) => x.localeCompare(y, undefined, { sensitivity: 'base', numeric: true });
  const num = (x: number | undefined, y: number | undefined) => (x ?? Infinity) - (y ?? Infinity) || 0;
  switch (sort.field) {
    case 'title':
      return dir * text(titleOf(a), titleOf(b));
    case 'artist':
      return dir * (text(a.artist ?? '', b.artist ?? '') || text(titleOf(a), titleOf(b)));
    case 'bpm':
      return dir * num(bpmOf(a), bpmOf(b));
    case 'key':
      return dir * (keyOrder(a) - keyOrder(b));
    case 'duration':
      return dir * (a.duration - b.duration);
  }
}

function matches(track: Track, filter: FilterOptions): boolean {
  if (filter.searchQuery) {
    const query = filter.searchQuery.toLowerCase();
    const haystack = [track.title, track.artist, track.album, track.fileName].filter(Boolean).join(' ').toLowerCase();
    if (!haystack.includes(query)) return false;
  }
  const bpm = bpmOf(track);
  if (bpm !== undefined) {
    if (filter.bpmMin !== undefined && bpm < filter.bpmMin) return false;
    if (filter.bpmMax !== undefined && bpm > filter.bpmMax) return false;
  }
  return true;
}

/**
 * Track browser: a tree of views on the left (collection, the automix queue, what has played, the
 * playlists), a sortable track list, and on the right the queue when it is pinned. Rows load with a double-click or a drag onto a
 * deck; the hover buttons load, queue and set the reference track.
 */
export const Browser = memo(function Browser({
  tracks,
  queue,
  played,
  loaded,
  playing,
  sortOption,
  filterOptions,
  shownTrack,
  referenceTrackId,
  direction,
  autoEnabled,
  playlists,
  autoPlaylistId,
  playlistActions,
  canImport,
  onImport,
  onSortChange,
  onFilterChange,
  onLoad,
  onToggleQueue,
  onMoveInQueue,
  onPlaceInQueue,
  onSetReference,
  onDirectionChange,
  onSmartOrder,
}: BrowserProps) {
  const [openView, setView] = useState<View>('collection');
  const [queuePinned, setQueuePinned] = useState(loadQueuePinned);
  const [openPlaylistId, setOpenPlaylistId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  /** How an open playlist is sorted; null is its own order. */
  const [playlistSort, setPlaylistSort] = useState<SortOption | null>(null);
  /** Where a dragged row would land in the open playlist. */
  const [dropAt, setDropAt] = useState<number | null>(null);
  const openPlaylist = openView === 'playlist' ? playlists.find((p) => p.id === openPlaylistId) ?? null : null;
  // A deleted playlist leaves the collection open.
  const view: View = openView === 'playlist' && !openPlaylist ? 'collection' : openView;
  /** The views that can be searched, sorted and ranked against a track. */
  const browsing = view === 'collection' || view === 'playlist';
  const byId = useMemo(() => new Map(tracks.map((t) => [t.id, t])), [tracks]);
  const queued = useMemo(() => new Set(queue), [queue]);
  const playedSet = useMemo(() => new Set(played), [played]);
  const reference = referenceTrackId ? byId.get(referenceTrackId) ?? null : null;
  const referenceAnalysis = reference ? effectiveAnalysis(reference) : null;

  const playlistRows = useMemo(() => new Map(playlists.map((p) => [p.id, playlistTracks(p, tracks)])), [playlists, tracks]);
  const playlistCounts = useMemo(() => new Map([...playlistRows].map(([id, rows]) => [id, rows.length])), [playlistRows]);

  const queueRows = useMemo(() => queue.flatMap((id) => byId.get(id) ?? []), [queue, byId]);

  const rows = useMemo(() => {
    if (view === 'queue') return queueRows;
    if (view === 'history') return played.flatMap((id) => byId.get(id) ?? []);
    const listed = openPlaylist ? playlistRows.get(openPlaylist.id) ?? [] : tracks;
    const shown = listed.filter((t) => matches(t, filterOptions));
    if (referenceAnalysis) {
      const refBpm = referenceAnalysis.bpm;
      return [...shown].sort((a, b) => {
        const da = Math.abs((bpmOf(a) ?? Infinity) - refBpm);
        const db = Math.abs((bpmOf(b) ?? Infinity) - refBpm);
        if (da !== db) return da - db;
        const ka = effectiveAnalysis(a)?.key;
        const kb = effectiveAnalysis(b)?.key;
        return (kb ? harmonicScore(referenceAnalysis.key, kb) : 0) - (ka ? harmonicScore(referenceAnalysis.key, ka) : 0);
      });
    }
    const sort = openPlaylist ? playlistSort : sortOption;
    return sort ? [...shown].sort((a, b) => compareTracks(a, b, sort)) : shown;
  }, [view, openPlaylist, playlistRows, playlistSort, queueRows, played, tracks, byId, filterOptions, referenceAnalysis, sortOption]);

  const listRef = useRef<HTMLDivElement>(null);
  /** Still to be scrolled to: its row may only be there once the view has changed. */
  const toShow = useRef<string | null>(null);
  useEffect(() => {
    const track = shownTrack ? byId.get(shownTrack.id) : undefined;
    toShow.current = track?.id ?? null;
    if (!track || rows.some((t) => t.id === track.id)) return;
    // Not in the open list: only filtered out of it, or somewhere else, and then the collection has it.
    const listed = openPlaylist ? playlistRows.get(openPlaylist.id)?.includes(track) : view === 'collection';
    if (!listed) setView('collection');
    const { searchQuery, bpmMin, bpmMax } = filterOptions;
    const found = matches(track, { searchQuery });
    const inRange = matches(track, { bpmMin, bpmMax });
    if (!found || !inRange) onFilterChange({ ...(found && { searchQuery }), ...(inRange && { bpmMin, bpmMax }) });
    // Only when asked: what the list shows later must not bring it back here.
  }, [shownTrack]);
  useEffect(() => {
    const index = toShow.current ? rows.findIndex((t) => t.id === toShow.current) : -1;
    const row = index < 0 ? null : listRef.current?.querySelectorAll('tbody tr')[index];
    if (!row) return;
    toShow.current = null;
    row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    row.animate([{ backgroundColor: 'var(--row-shown)' }, { backgroundColor: 'var(--row-shown)', offset: 0.6 }, {}], { duration: 2000, easing: 'ease-out' });
  }, [rows, shownTrack]);

  const sortBy = (field: SortOption['field']) => {
    if (!browsing || referenceAnalysis) return;
    if (view === 'playlist') {
      // Up, down, then back to the playlist's own order.
      if (playlistSort?.field !== field) setPlaylistSort({ field, direction: 'asc' });
      else setPlaylistSort(playlistSort.direction === 'asc' ? { field, direction: 'desc' } : null);
      return;
    }
    const direction = sortOption.field === field && sortOption.direction === 'asc' ? 'desc' : 'asc';
    onSortChange({ field, direction });
  };

  /** Double-click loads the deck that isn't playing (deck A when both are idle). */
  const idleDeck: DeckId = playing.A && !playing.B ? 'B' : 'A';

  const onDragStart = (e: DragEvent<HTMLTableRowElement>, track: Track) => {
    e.dataTransfer.setData(TRACK_DRAG_TYPE, track.id);
    e.dataTransfer.setData('text/plain', titleOf(track));
    e.dataTransfer.effectAllowed = 'copy';
  };

  const pinQueue = (pinned: boolean) => {
    setQueuePinned(pinned);
    saveQueuePinned(pinned);
    // Beside itself it would only take the list's place.
    if (pinned && view === 'queue') setView('collection');
  };

  const open = (id: string) => {
    setView('playlist');
    setOpenPlaylistId(id);
    setPlaylistSort(null);
  };
  /** Makes a playlist and asks for its name. */
  const create = (trackKeys?: string[]) => {
    const id = playlistActions.create(trackKeys);
    setRenamingId(id);
    return id;
  };

  // Rows can be dragged into another order while the playlist shows its own, in full.
  const filtered = !!filterOptions.searchQuery || filterOptions.bpmMin !== undefined || filterOptions.bpmMax !== undefined;
  const reorderable = !!openPlaylist && !playlistSort && !referenceAnalysis && !filtered;
  const onRowDragOver = (e: DragEvent<HTMLTableRowElement>, index: number) => {
    if (!reorderable || !e.dataTransfer.types.includes(TRACK_DRAG_TYPE)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    const box = e.currentTarget.getBoundingClientRect();
    const at = e.clientY < box.top + box.height / 2 ? index : index + 1;
    if (at !== dropAt) setDropAt(at);
  };
  const onRowDrop = (e: DragEvent<HTMLTableRowElement>) => {
    const track = byId.get(e.dataTransfer.getData(TRACK_DRAG_TYPE));
    setDropAt(null);
    if (!reorderable || !track || dropAt === null) return;
    e.preventDefault();
    playlistActions.moveTrack(openPlaylist.id, trackKey(track), rows[dropAt] ? trackKey(rows[dropAt]) : null);
  };

  const viewTitle = openPlaylist ? openPlaylist.name : view === 'collection' ? 'Collection' : view === 'queue' ? 'Queue' : 'History';

  return (
    <div className={`browser ${queuePinned ? 'queue-pinned' : ''}`}>
      <aside className="browser-side">
        <input
          type="search"
          className="browser-search"
          placeholder="Search"
          value={filterOptions.searchQuery || ''}
          onChange={(e) => {
            if (!browsing) setView('collection');
            onFilterChange({ ...filterOptions, searchQuery: e.target.value });
          }}
        />
        <nav className="browser-tree">
          <button className={`tree-item ${view === 'collection' ? 'active' : ''}`} onClick={() => setView('collection')}>
            <span className="tree-icon">♫</span>
            <span>Collection</span>
            <span className="tree-count">{tracks.length}</span>
          </button>
          <div className="tree-queue">
            <button className={`tree-item ${view === 'queue' ? 'active' : ''}`} onClick={() => setView('queue')}>
              <span className="tree-icon">≡</span>
              <span>Queue</span>
              <span className="tree-count">{queue.length}</span>
            </button>
            <button
              className={`queue-pin ${queuePinned ? 'on' : ''}`}
              aria-pressed={queuePinned}
              aria-label="Pin the queue"
              onClick={() => pinQueue(!queuePinned)}
              title={queuePinned ? 'Unpin the queue' : 'Pin the queue to the right of the track list'}>
              <PinIcon />
            </button>
          </div>
          <button className={`tree-item ${view === 'history' ? 'active' : ''}`} onClick={() => setView('history')}>
            <span className="tree-icon">↺</span>
            <span>History</span>
            <span className="tree-count">{played.length}</span>
          </button>
          <PlaylistTree
            playlists={playlists}
            counts={playlistCounts}
            openId={openPlaylist?.id ?? null}
            autoId={autoPlaylistId}
            renamingId={renamingId}
            onOpen={open}
            onCreate={() => open(create())}
            onStartRename={setRenamingId}
            onRename={playlistActions.rename}
            onDelete={playlistActions.remove}
            onDropTrack={(id, trackId) => {
              const track = byId.get(trackId);
              if (track) playlistActions.addTracks(id, [trackKey(track)]);
            }}
          />
        </nav>
        <button
          className="browser-import"
          onClick={() => onImport(openPlaylist?.id ?? null)}
          disabled={!canImport}
          title={!canImport ? 'The library is still loading' : openPlaylist ? `Import files into “${openPlaylist.name}”` : undefined}>
          {!canImport ? 'Loading library…' : openPlaylist ? `+ Import into ${openPlaylist.name}` : '+ Import tracks'}
        </button>
      </aside>

      <div className="browser-main">
        <div className="browser-toolbar">
          <span className="toolbar-title">{viewTitle}</span>
          <span className="toolbar-count">{rows.length}</span>
          {openPlaylist && (
            <button
              className={`toolbar-btn ${autoPlaylistId === openPlaylist.id ? 'on' : ''}`}
              aria-pressed={autoPlaylistId === openPlaylist.id}
              onClick={() => playlistActions.setAuto(autoPlaylistId === openPlaylist.id ? null : openPlaylist.id)}
              title="Auto picks its next tracks from this playlist only; the queue still goes first">
              {autoPlaylistId === openPlaylist.id ? 'Auto plays only this ✓' : 'Auto plays only this'}
            </button>
          )}
          {browsing && reference && (
            <button className="toolbar-chip" onClick={() => onSetReference(null)} title="Stop sorting by compatibility">
              ★ Sorted for {titleOf(reference)} ×
            </button>
          )}
          <span className="toolbar-spacer" />
          {browsing && (
            <span className="bpm-range" title="Show only tracks in this BPM range">
              <input
                type="number"
                placeholder="min"
                value={filterOptions.bpmMin ?? ''}
                onChange={(e) => onFilterChange({ ...filterOptions, bpmMin: e.target.value ? Number(e.target.value) : undefined })}
              />
              <span>–</span>
              <input
                type="number"
                placeholder="max"
                value={filterOptions.bpmMax ?? ''}
                onChange={(e) => onFilterChange({ ...filterOptions, bpmMax: e.target.value ? Number(e.target.value) : undefined })}
              />
              <span className="bpm-range-label">BPM</span>
            </span>
          )}
          {view === 'queue' && (
            <QueueOrder direction={direction} length={queue.length} onDirectionChange={onDirectionChange} onSmartOrder={onSmartOrder} />
          )}
        </div>

        <div className="browser-list" ref={listRef}>
          {rows.length === 0 ? (
            <div className="browser-empty">
              {view === 'collection' && tracks.length === 0 && 'No tracks yet. Import some audio files to get started.'}
              {view === 'collection' && tracks.length > 0 && 'Nothing matches.'}
              {openPlaylist &&
                (playlistCounts.get(openPlaylist.id)
                  ? 'Nothing matches.'
                  : `“${openPlaylist.name}” is empty. Import tracks into it, or add them from the collection: drag them onto its name, or use ♪ on a row.`)}
              {view === 'queue' &&
                `Queue is empty. Add tracks with + in the collection.${autoEnabled ? ' Auto picks the best match when the queue is empty.' : ''}`}
              {view === 'history' && 'Nothing has played yet.'}
            </div>
          ) : (
            <table className="track-table">
              <colgroup>
                <col className="col-art" />
                <col className="col-num" />
                <col className="col-title" />
                <col className="col-artist" />
                <col className="col-bpm" />
                <col className="col-key" />
                <col className="col-time" />
                <col className="col-actions" />
              </colgroup>
              <thead>
                <tr>
                  <th />
                  <th
                    className={`cell-num ${playlistSort && openPlaylist ? 'sortable' : ''}`}
                    onClick={() => setPlaylistSort(null)}
                    title={openPlaylist ? 'The playlist’s own order; drag rows to change it' : undefined}>
                    #
                  </th>
                  {COLUMNS.map(({ field, label, className }) => {
                    const sortable = browsing && !referenceAnalysis;
                    const sort = openPlaylist ? playlistSort : sortOption;
                    const sorted = sortable && sort?.field === field;
                    return (
                      <th
                        key={field}
                        className={`${className} ${sortable ? 'sortable' : ''} ${sorted ? 'sorted' : ''}`}
                        onClick={() => sortBy(field)}>
                        {label}
                        {sorted && <span className="sort-arrow">{sort?.direction === 'asc' ? '▲' : '▼'}</span>}
                      </th>
                    );
                  })}
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((track, index) => {
                  const analysis = effectiveAnalysis(track);
                  const bpm = analysis?.bpm;
                  const loadedOn = loaded.A === track.id ? 'A' : loaded.B === track.id ? 'B' : null;
                  const isReference = track.id === referenceTrackId;
                  const clash =
                    !!referenceAnalysis && !isReference && !!analysis?.key && harmonicScore(referenceAnalysis.key, analysis.key) < 0.5;
                  const bpmDiff = referenceAnalysis && bpm ? bpm - referenceAnalysis.bpm : null;
                  const classes = [
                    'row',
                    loadedOn ? `loaded-${loadedOn.toLowerCase()}` : '',
                    queued.has(track.id) ? 'queued' : '',
                    playedSet.has(track.id) && view !== 'history' ? 'played' : '',
                    isReference ? 'reference' : '',
                    reorderable && dropAt === index ? 'drop-before' : '',
                    reorderable && dropAt === rows.length && index === rows.length - 1 ? 'drop-after' : '',
                  ].join(' ');
                  return (
                    <tr
                      key={`${track.id}-${index}`}
                      className={classes}
                      draggable
                      onDragStart={(e) => onDragStart(e, track)}
                      onDragEnd={() => setDropAt(null)}
                      onDragOver={(e) => onRowDragOver(e, index)}
                      onDrop={onRowDrop}
                      onDoubleClick={() => onLoad(idleDeck, track)}>
                      <td className="cell-art">
                        {track.artwork ? <img src={track.artwork} alt="" className="row-art" /> : <span className="row-art row-art-empty" />}
                      </td>
                      <td className="cell-num">
                        {loadedOn ? <span className={`deck-tag deck-tag-${loadedOn.toLowerCase()}`}>{loadedOn}</span> : index + 1}
                      </td>
                      <td className="cell-title">
                        <span className="row-title">{titleOf(track)}</span>
                      </td>
                      <td className="cell-artist">{track.artist ?? ''}</td>
                      <td className="cell-bpm">
                        {track.analysisStatus === 'pending' && <span className="bpm-pending">…</span>}
                        {track.analysisStatus === 'analyzing' && <span className="spinner" title="Analysing" />}
                        {track.analysisStatus === 'error' && <span className="bpm-error">err</span>}
                        {track.analysisStatus === 'complete' && bpm && (
                          <>
                            {bpm.toFixed(1)}
                            {track.overrides?.tempoMultiplier && <span title="Tempo octave corrected by hand">*</span>}
                            {bpmDiff !== null && (
                              <span className={`bpm-diff ${Math.abs(bpmDiff) < 1 ? 'match' : ''}`}>
                                {bpmDiff > 0 ? '+' : ''}
                                {bpmDiff.toFixed(1)}
                              </span>
                            )}
                          </>
                        )}
                      </td>
                      <td className="cell-key">{analysis?.key && <KeyBadge trackKey={analysis.key} dimmed={clash} />}</td>
                      <td className="cell-time">{formatTime(track.duration)}</td>
                      <td className="cell-actions">
                        {view === 'queue' ? (
                          <>
                            <button className="row-btn" onClick={() => onMoveInQueue(track.id, -1)} disabled={index === 0} title="Move up">
                              ↑
                            </button>
                            <button
                              className="row-btn"
                              onClick={() => onMoveInQueue(track.id, 1)}
                              disabled={index === rows.length - 1}
                              title="Move down">
                              ↓
                            </button>
                            <button className="row-btn" onClick={() => onToggleQueue(track.id)} title="Remove from the queue">
                              ×
                            </button>
                          </>
                        ) : (
                          <>
                            <button className="row-btn row-btn-a" onClick={() => onLoad('A', track)} title="Load on deck A">
                              A
                            </button>
                            <button className="row-btn row-btn-b" onClick={() => onLoad('B', track)} title="Load on deck B">
                              B
                            </button>
                            <button
                              className={`row-btn ${queued.has(track.id) ? 'on' : ''}`}
                              onClick={() => onToggleQueue(track.id)}
                              title={queued.has(track.id) ? 'Remove from the queue' : 'Add to the queue'}>
                              {queued.has(track.id) ? '✓' : '+'}
                            </button>
                            <button
                              className={`row-btn ${isReference ? 'on' : ''}`}
                              onClick={() => onSetReference(isReference ? null : track.id)}
                              title="Sort the collection by compatibility with this track">
                              {isReference ? '★' : '☆'}
                            </button>
                            {openPlaylist ? (
                              <button
                                className="row-btn"
                                onClick={() => playlistActions.removeTrack(openPlaylist.id, trackKey(track))}
                                title={`Remove from “${openPlaylist.name}”; it stays in the collection`}>
                                ×
                              </button>
                            ) : (
                              <select
                                className="row-btn row-select"
                                value=""
                                aria-label="Add to a playlist"
                                title="Add to a playlist"
                                onChange={(e) => {
                                  if (e.target.value === NEW_PLAYLIST) create([trackKey(track)]);
                                  else playlistActions.addTracks(e.target.value, [trackKey(track)]);
                                }}>
                                <option value="" hidden>
                                  ♪
                                </option>
                                {playlists.map((p) => {
                                  const has = p.tracks.includes(trackKey(track));
                                  return (
                                    <option key={p.id} value={p.id} disabled={has}>
                                      {has ? `✓ ${p.name}` : p.name}
                                    </option>
                                  );
                                })}
                                <option value={NEW_PLAYLIST}>New playlist…</option>
                              </select>
                            )}
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {queuePinned && (
        <QueuePanel
          tracks={queueRows}
          loaded={loaded}
          direction={direction}
          onDirectionChange={onDirectionChange}
          onSmartOrder={onSmartOrder}
          onLoad={(track) => onLoad(idleDeck, track)}
          onPlace={onPlaceInQueue}
          onRemove={onToggleQueue}
          onUnpin={() => pinQueue(false)}
        />
      )}
    </div>
  );
});
