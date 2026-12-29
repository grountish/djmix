import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from './AppContext';
import { applyPhoneCommand, type PhoneCommand, phoneLibrary, phoneLive, type PhoneRules } from './phoneQueue';

export interface PhoneStatus {
  on: boolean;
  /** The page's address, its key included; null while off or without a network. */
  url: string | null;
  /** Phones with the page open. */
  phones: number;
}

/** The server for the phone page, in the desktop app only (electron/preload.js). */
interface PhoneAPI {
  start: () => Promise<PhoneStatus>;
  stop: () => Promise<PhoneStatus>;
  status: () => Promise<PhoneStatus>;
  publish: (news: { library?: string; live?: string; artwork?: [id: string, dataUrl: string][] }) => Promise<void>;
  onStatus: (handler: (status: PhoneStatus) => void) => () => void;
  onCommand: (handler: (command: PhoneCommand) => void) => () => void;
}

declare global {
  interface Window {
    phoneAPI?: PhoneAPI;
  }
}

export interface PhoneRemote {
  /** False in a browser, and in the desktop app until it has restarted with this version. */
  available: boolean;
  status: PhoneStatus;
  error: string | null;
  start: () => void;
  stop: () => void;
  /** Asks again: the address changes with the network. */
  refresh: () => void;
}

const OFF: PhoneStatus = { on: false, url: null, phones: 0 };

/** The best next tracks are worked out again this often: their scores improve while the app plans mixes in the background. */
const RANK_MS = 10_000;

/** Keeps the phone page up to date with the library, the decks and the queue, and does what it asks. `rules` must keep its identity. */
export function usePhoneRemote(rules?: PhoneRules): PhoneRemote {
  const { state, actions } = useApp();
  const { editQueue } = actions;
  const [status, setStatus] = useState<PhoneStatus>(OFF);
  const [error, setError] = useState<string | null>(null);
  const api = window.phoneAPI;

  const ask = useCallback((question: Promise<PhoneStatus> | undefined) => {
    question?.then(
      (answer) => {
        setStatus(answer);
        setError(null);
      },
      (e) => setError(e instanceof Error ? e.message : String(e)),
    );
  }, []);

  useEffect(() => {
    // Still on when only the window was reloaded.
    ask(api?.status());
    return api?.onStatus(setStatus);
  }, [api, ask]);

  const tracks = useRef(state.tracks);
  tracks.current = state.tracks;
  useEffect(
    () =>
      api?.onCommand((command) => {
        if (tracks.current.some((track) => track.id === command.id)) editQueue((queue) => applyPhoneCommand(queue, command));
      }),
    [api, editQueue],
  );

  const { on } = status;
  const library = useMemo(() => (on ? JSON.stringify(phoneLibrary(state.tracks)) : null), [on, state.tracks]);
  const { deckA, deckB, queue, played } = state;
  const { enabled: auto, direction, style, next } = state.automix;
  const incoming = next?.live ? next.incoming : null;
  const [round, setRound] = useState(0);
  const watched = status.phones > 0;
  useEffect(() => {
    if (!watched) return;
    const timer = setInterval(() => setRound((n) => n + 1), RANK_MS);
    return () => clearInterval(timer);
  }, [watched]);
  const live = useMemo(
    () =>
      on
        ? JSON.stringify(
            phoneLive(
              {
                tracks: state.tracks,
                queue,
                played,
                auto,
                direction,
                style,
                incoming,
                decks: {
                  A: { track: deckA.track, loading: deckA.loading, playing: deckA.playback.isPlaying },
                  B: { track: deckB.track, loading: deckB.loading, playing: deckB.playback.isPlaying },
                },
              },
              rules,
            ),
          )
        : null,
    [on, round, state.tracks, queue, played, auto, direction, style, incoming, deckA.track, deckA.loading, deckA.playback.isPlaying, deckB.track, deckB.loading, deckB.playback.isPlaying, rules],
  );

  // Covers go over once each; the server forgets them when it is switched off.
  const session = on ? (status.url ?? 'no network') : null;
  const covered = useRef<{ session: string | null; ids: Set<string> }>({ session: null, ids: new Set() });
  useEffect(() => {
    if (covered.current.session !== session) covered.current = { session, ids: new Set() };
    if (!session) return;
    const { ids } = covered.current;
    const artwork = state.tracks.flatMap((track): [string, string][] => (track.artwork && !ids.has(track.id) ? [[track.id, track.artwork]] : []));
    if (artwork.length === 0) return;
    for (const [id] of artwork) ids.add(id);
    void api?.publish({ artwork });
  }, [api, session, state.tracks]);
  useEffect(() => {
    if (library) void api?.publish({ library });
  }, [api, session, library]);
  useEffect(() => {
    if (live) void api?.publish({ live });
  }, [api, session, live]);

  return {
    available: !!api,
    status,
    error,
    start: useCallback(() => ask(api?.start()), [api, ask]),
    stop: useCallback(() => ask(api?.stop()), [api, ask]),
    refresh: useCallback(() => ask(api?.status()), [api, ask]),
  };
}
