import React, { createContext, useContext, useReducer, useCallback, useEffect, useRef } from 'react';
import type {
  AnalysisOverrides,
  CrossfaderSettings,
  DeckState,
  EqBand,
  FilterOptions,
  FxSettings,
  FxType,
  FxUnit,
  LoopState,
  PlaybackMode,
  SortOption,
  SyncMode,
  Track,
} from '@/types';
import { effectiveAnalysis } from '@/audio/analysis/overrides';
import { mergeTracks } from './library';
import { clampHoldBpm, loadMixerPrefs, type MixerPrefs, saveMixerPrefs, type TempoHold } from './mixerPrefs';
import { placeInQueue } from './queue';
import {
  getDeckLoop,
  loadAudioBufferToDeck,
  playDeck,
  playDeckInSync,
  seekDeck,
  setDeckGrid,
  setDeckTimeUpdateCallback,
  setDeckEndedCallback,
  setDeckPlaybackMode,
  setDeckPlaybackRate,
  setDeckSemitones,
  syncDeckPhase,
  isDeckEnginePlaying,
  forceStopDeck,
} from '@/audio/playbackEngine';
import {
  endDeckLeave,
  leaveDeck as leaveDeckInEcho,
  releaseDeckFx,
  restoreDeckFx,
  setCrossfaderCurve as applyCrossfaderCurve,
  setDeckFx as applyDeckFx,
  setDeckFxTempo,
} from '@/audio/fxEngine';
import { getMixGraph } from '@/audio/engine/liveGraph';
import { STRETCH_LEAD } from '@/audio/engine/stretch';
import { trackClock } from '@/audio/mix/trackClock';
import { isElectronEnvironment } from '@/audio/fileImporter';
import { decodeAudioFile } from '@/audio/decoder';
import { ensureWaveform, type WaveformOverview } from '@/audio/waveformCache';
import {
  setChannelFader,
  setCrossfader,
  setDeckAutoGain,
  setDeckEq,
  setDeckFilter,
  setMasterVolume,
} from '@/audio/mixingEngine';
import { cancelTransition, describePlan, formatCountdown, startAutomixTransition } from '@/audio/automixController';
import { orderSet, sequencerTrackFromAnalysis, type TempoDirection } from '@/audio/mix/sequencer';
import type { MixStyle, MixTiming } from '@/audio/mix/mixPoints';
import type { SplitPlan } from '@/audio/mix/splitPlan';
import { holdRate } from '@/audio/mix/tempoPlan';
import { crossfaderGainsFor } from '@/audio/engine/crossfaderCurve';
import { BRIDGE_STYLES, type BridgeStyle } from '@/audio/mix/bridge';
import { eqDbToGain } from '@/audio/mix/templates';
import { eqGainToKnob } from '@/audio/engine/curves';
import { installTestBridge } from '@/testBridge';

/** Fields to merge into one track. */
export type TrackPatch = Pick<Track, 'id'> & Partial<Track>;

/** The transition coming up (or running): which deck goes where, and the plan. */
export interface NextMix {
  outgoing: 'A' | 'B';
  incoming: 'A' | 'B';
  outgoingTrackId: string;
  incomingTrackId: string;
  timing: MixTiming;
  /** True while this plan is being played. */
  live: boolean;
  plan: SplitPlan;
}

/** The user's choice of outgoing bar for the next mix to start on, for one track. */
export interface MixStartBar {
  trackId: string;
  bar: number;
}

export interface AppState {
  tracks: Track[];
  sortOption: SortOption;
  filterOptions: FilterOptions;
  deckA: DeckState;
  deckB: DeckState;
  crossfader: number;
  crossfaderCurve: CrossfaderSettings;
  /** What SYNC lines up. */
  syncMode: SyncMode;
  /** The tempo every track is played at while held (see TempoHold). */
  hold: TempoHold;
  masterVolume: number;
  referenceTrackId: string | null;
  /** Track ids automix plays next, in order. */
  queue: string[];
  /** Track ids already played this session; automix won't repeat them. */
  played: string[];
  automix: {
    enabled: boolean;
    isTransitioning: boolean;
    activeDeck: 'A' | 'B' | null;
    /** What the last transition plan does, for the status bar. */
    status: string | null;
    /** Which way the set's tempo travels when automix orders or picks tracks. */
    direction: TempoDirection;
    /** How automix and Mix now mix: a blend, or with the incoming intro held on a loop. */
    style: MixStyle;
    /** Songs that would talk over each other aren't blended: only their drums overlap. Null: they are. */
    bridge: BridgeStyle | null;
    /** The mix coming up (Auto's, or what Mix now would do), or the one running. */
    next: NextMix | null;
    startBar: MixStartBar | null;
  };
}

type Action =
  | { type: 'ADD_TRACKS'; tracks: Track[] }
  | { type: 'UPDATE_TRACK'; patch: TrackPatch }
  | { type: 'SET_TRACK_WAVEFORM'; trackId: string; waveform: WaveformOverview }
  | { type: 'SET_TRACK_OVERRIDES'; trackId: string; overrides: AnalysisOverrides | undefined }
  | { type: 'REMOVE_TRACK'; trackId: string }
  | { type: 'SET_SORT'; sortOption: SortOption }
  | { type: 'SET_FILTER'; filterOptions: FilterOptions }
  | { type: 'SET_DECK_TRACK'; deck: 'A' | 'B'; track: Track | null }
  | { type: 'SET_DECK_LOADING'; deck: 'A' | 'B'; track: Track | null }
  | { type: 'SET_DECK_PLAYING'; deck: 'A' | 'B'; isPlaying: boolean }
  | { type: 'SET_DECK_ENDED'; deck: 'A' | 'B' }
  | { type: 'SET_DECK_TIME'; deck: 'A' | 'B'; currentTime: number }
  | { type: 'SET_DECK_PLAYBACK_RATE'; deck: 'A' | 'B'; rate: number }
  | { type: 'SET_DECK_TARGET_BPM'; deck: 'A' | 'B'; targetBpm: number | null }
  | { type: 'SET_DECK_MODE'; deck: 'A' | 'B'; mode: PlaybackMode }
  | { type: 'SET_DECK_VOLUME'; deck: 'A' | 'B'; volume: number }
  | { type: 'SET_DECK_CUE'; deck: 'A' | 'B'; cuePoint: number | null }
  | { type: 'SET_DECK_EQ'; deck: 'A' | 'B'; band: EqBand; value: number }
  | { type: 'SET_DECK_FILTER'; deck: 'A' | 'B'; value: number }
  | { type: 'SET_DECK_LOOP'; deck: 'A' | 'B'; loop: LoopState | null }
  | { type: 'SET_DECK_FX'; deck: 'A' | 'B'; fx: FxSettings }
  | { type: 'SET_DECK_LEAVING'; deck: 'A' | 'B'; leaving: boolean }
  | { type: 'SET_DECK_TRIM'; deck: 'A' | 'B'; trimDb: number }
  | { type: 'SET_CROSSFADER'; value: number }
  | { type: 'SET_CROSSFADER_CURVE'; settings: CrossfaderSettings }
  | { type: 'SET_SYNC_MODE'; mode: SyncMode }
  | { type: 'SET_HOLD'; hold: TempoHold }
  | { type: 'SET_MASTER_VOLUME'; volume: number }
  | { type: 'SET_REFERENCE_TRACK'; trackId: string | null }
  | { type: 'SET_AUTOMIX_ENABLED'; enabled: boolean }
  | { type: 'SET_AUTOMIX_TRANSITIONING'; isTransitioning: boolean }
  | { type: 'SET_AUTOMIX_ACTIVE_DECK'; deck: 'A' | 'B' | null }
  | { type: 'SET_AUTOMIX_STATUS'; status: string | null }
  | { type: 'SET_AUTOMIX_DIRECTION'; direction: TempoDirection }
  | { type: 'SET_MIX_STYLE'; style: MixStyle; bridge: BridgeStyle | null }
  | { type: 'SET_QUEUE'; queue: string[] }
  | { type: 'EDIT_QUEUE'; edit: (queue: string[]) => string[] }
  | { type: 'MARK_PLAYED'; trackId: string }
  | { type: 'SET_AUTOMIX_NEXT'; next: NextMix | null }
  | { type: 'SET_MIX_START_BAR'; startBar: MixStartBar | null };

const createInitialDeckState = (fx: FxSettings): DeckState => ({
  track: null,
  loading: null,
  playback: {
    isPlaying: false,
    currentTime: 0,
    duration: 0,
    playbackRate: 1,
    volume: 1,
  },
  cuePoint: null,
  targetBpm: null,
  playbackMode: 'rate',
  eq: { low: 0, mid: 0, high: 0 },
  filter: 0,
  loop: null,
  fx,
  leaving: false,
  trimDb: 0,
});

const mixerPrefs = loadMixerPrefs();

const initialState: AppState = {
  tracks: [],
  sortOption: { field: 'title', direction: 'asc' },
  filterOptions: {},
  deckA: createInitialDeckState(mixerPrefs.fx.A),
  deckB: createInitialDeckState(mixerPrefs.fx.B),
  crossfader: 0,
  crossfaderCurve: mixerPrefs.crossfader,
  syncMode: mixerPrefs.syncMode,
  hold: mixerPrefs.hold,
  masterVolume: 1,
  referenceTrackId: null,
  queue: [],
  played: [],
  automix: {
    enabled: false,
    isTransitioning: false,
    activeDeck: null,
    status: null,
    direction: 'up',
    style: mixerPrefs.mixStyle,
    bridge: mixerPrefs.bridge,
    next: null,
    startBar: null,
  },
};

function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case 'ADD_TRACKS':
      return { ...state, tracks: mergeTracks(state.tracks, action.tracks) };

    case 'UPDATE_TRACK': {
      // A patch, not a replacement: the analysis that sends it started from an older copy of the
      // track, and must not undo a waveform or a correction attached in the meantime. Decks hold
      // their own copy of the track, so it reaches them too.
      const patched = (t: Track): Track => (t.id === action.patch.id ? { ...t, ...action.patch } : t);
      const deck = (d: DeckState): DeckState => (d.track ? { ...d, track: patched(d.track) } : d);
      return {
        ...state,
        tracks: state.tracks.map(patched),
        deckA: deck(state.deckA),
        deckB: deck(state.deckB),
      };
    }

    case 'SET_TRACK_WAVEFORM': {
      // The overview is loaded lazily; attach it to the list entry and to any deck copy.
      const withWaveform = (t: Track): Track => (t.id === action.trackId ? { ...t, ...action.waveform } : t);
      const deck = (d: DeckState): DeckState => (d.track ? { ...d, track: withWaveform(d.track) } : d);
      return {
        ...state,
        tracks: state.tracks.map(withWaveform),
        deckA: deck(state.deckA),
        deckB: deck(state.deckB),
      };
    }

    case 'SET_TRACK_OVERRIDES': {
      // Decks hold their own copy of the track: update it too so they redraw at once.
      const withOverrides = (t: Track): Track =>
        t.id === action.trackId ? { ...t, overrides: action.overrides } : t;
      const deck = (d: DeckState): DeckState => (d.track ? { ...d, track: withOverrides(d.track) } : d);
      return {
        ...state,
        tracks: state.tracks.map(withOverrides),
        deckA: deck(state.deckA),
        deckB: deck(state.deckB),
      };
    }

    case 'REMOVE_TRACK':
      return {
        ...state,
        tracks: state.tracks.filter((t) => t.id !== action.trackId),
        queue: state.queue.filter((id) => id !== action.trackId),
      };

    case 'SET_SORT':
      return { ...state, sortOption: action.sortOption };

    case 'SET_FILTER':
      return { ...state, filterOptions: action.filterOptions };

    case 'SET_DECK_LOADING': {
      const deckKey = action.deck === 'A' ? 'deckA' : 'deckB';
      if (state[deckKey].loading === action.track) return state;
      return { ...state, [deckKey]: { ...state[deckKey], loading: action.track } };
    }

    case 'SET_DECK_TRACK': {
      const deckKey = action.deck === 'A' ? 'deckA' : 'deckB';
      return {
        ...state,
        // A track put on a deck is up for playing again, even if it was played (or skipped)
        // earlier in the set; Auto would otherwise refuse to mix into it.
        played: action.track ? state.played.filter((id) => id !== action.track!.id) : state.played,
        [deckKey]: {
          ...state[deckKey],
          track: action.track,
          loading: null,
          cuePoint: null,
          loop: null,
          // The GAIN knob was set for the track before; the auto trim covers this one.
          trimDb: 0,
          playback: {
            ...state[deckKey].playback,
            currentTime: 0,
            duration: action.track?.duration || 0,
            isPlaying: false,
            ended: false,
          },
        },
      };
    }

    case 'SET_DECK_PLAYING': {
      const deckKey = action.deck === 'A' ? 'deckA' : 'deckB';
      return {
        ...state,
        [deckKey]: {
          ...state[deckKey],
          playback: { ...state[deckKey].playback, isPlaying: action.isPlaying, ended: false },
        },
      };
    }

    case 'SET_DECK_ENDED': {
      const deckKey = action.deck === 'A' ? 'deckA' : 'deckB';
      return {
        ...state,
        [deckKey]: {
          ...state[deckKey],
          playback: { ...state[deckKey].playback, isPlaying: false, ended: true },
        },
      };
    }

    case 'SET_DECK_TIME': {
      const deckKey = action.deck === 'A' ? 'deckA' : 'deckB';
      return {
        ...state,
        [deckKey]: {
          ...state[deckKey],
          playback: { ...state[deckKey].playback, currentTime: action.currentTime, ended: false },
        },
      };
    }

    case 'SET_DECK_PLAYBACK_RATE': {
      const deckKey = action.deck === 'A' ? 'deckA' : 'deckB';
      return {
        ...state,
        [deckKey]: {
          ...state[deckKey],
          playback: { ...state[deckKey].playback, playbackRate: action.rate },
        },
      };
    }

    case 'SET_DECK_TARGET_BPM': {
      const deckKey = action.deck === 'A' ? 'deckA' : 'deckB';
      return {
        ...state,
        [deckKey]: {
          ...state[deckKey],
          targetBpm: action.targetBpm,
        },
      };
    }

    case 'SET_DECK_MODE': {
      const deckKey = action.deck === 'A' ? 'deckA' : 'deckB';
      return {
        ...state,
        [deckKey]: {
          ...state[deckKey],
          playbackMode: action.mode,
        },
      };
    }

    case 'SET_DECK_VOLUME': {
      const deckKey = action.deck === 'A' ? 'deckA' : 'deckB';
      return {
        ...state,
        [deckKey]: {
          ...state[deckKey],
          playback: { ...state[deckKey].playback, volume: action.volume },
        },
      };
    }

    case 'SET_DECK_CUE': {
      const deckKey = action.deck === 'A' ? 'deckA' : 'deckB';
      return { ...state, [deckKey]: { ...state[deckKey], cuePoint: action.cuePoint } };
    }

    case 'SET_DECK_EQ': {
      const deckKey = action.deck === 'A' ? 'deckA' : 'deckB';
      return {
        ...state,
        [deckKey]: { ...state[deckKey], eq: { ...state[deckKey].eq, [action.band]: action.value } },
      };
    }

    case 'SET_DECK_FILTER': {
      const deckKey = action.deck === 'A' ? 'deckA' : 'deckB';
      return { ...state, [deckKey]: { ...state[deckKey], filter: action.value } };
    }

    case 'SET_DECK_LOOP': {
      const deckKey = action.deck === 'A' ? 'deckA' : 'deckB';
      return { ...state, [deckKey]: { ...state[deckKey], loop: action.loop } };
    }

    case 'SET_DECK_LEAVING': {
      const deckKey = action.deck === 'A' ? 'deckA' : 'deckB';
      return { ...state, [deckKey]: { ...state[deckKey], leaving: action.leaving } };
    }

    case 'SET_DECK_FX': {
      const deckKey = action.deck === 'A' ? 'deckA' : 'deckB';
      return { ...state, [deckKey]: { ...state[deckKey], fx: action.fx } };
    }

    case 'SET_DECK_TRIM': {
      const deckKey = action.deck === 'A' ? 'deckA' : 'deckB';
      return { ...state, [deckKey]: { ...state[deckKey], trimDb: action.trimDb } };
    }

    case 'SET_CROSSFADER':
      return { ...state, crossfader: action.value };

    case 'SET_CROSSFADER_CURVE':
      return { ...state, crossfaderCurve: action.settings };

    case 'SET_SYNC_MODE':
      return { ...state, syncMode: action.mode };

    case 'SET_HOLD':
      return { ...state, hold: action.hold };

    case 'SET_MASTER_VOLUME':
      return { ...state, masterVolume: action.volume };

    case 'SET_REFERENCE_TRACK':
      return { ...state, referenceTrackId: action.trackId };

    case 'SET_AUTOMIX_ENABLED':
      return {
        ...state,
        automix: { ...state.automix, enabled: action.enabled },
      };

    case 'SET_AUTOMIX_TRANSITIONING':
      return {
        ...state,
        automix: { ...state.automix, isTransitioning: action.isTransitioning },
      };

    case 'SET_AUTOMIX_ACTIVE_DECK':
      return {
        ...state,
        automix: { ...state.automix, activeDeck: action.deck },
      };

    case 'SET_AUTOMIX_STATUS':
      return { ...state, automix: { ...state.automix, status: action.status } };

    case 'SET_AUTOMIX_DIRECTION':
      return { ...state, automix: { ...state.automix, direction: action.direction } };

    case 'SET_MIX_STYLE':
      return { ...state, automix: { ...state.automix, style: action.style, bridge: action.bridge } };

    case 'SET_AUTOMIX_NEXT':
      return { ...state, automix: { ...state.automix, next: action.next } };

    case 'SET_MIX_START_BAR':
      return { ...state, automix: { ...state.automix, startBar: action.startBar } };

    case 'SET_QUEUE':
      return { ...state, queue: action.queue };

    case 'EDIT_QUEUE': {
      const queue = action.edit(state.queue);
      return queue === state.queue ? state : { ...state, queue };
    }

    case 'MARK_PLAYED':
      return state.played.includes(action.trackId)
        ? state
        : { ...state, played: [...state.played, action.trackId] };

    default:
      return state;
  }
}

interface AppContextValue {
  state: AppState;
  actions: {
    addTracks: (tracks: Track[]) => void;
    /** Merges the given fields into the track (by `id`) in the library and on the decks. */
    updateTrack: (patch: TrackPatch) => void;
    /** Stores the user's analysis corrections on the library track and any deck copy of it. */
    setTrackOverrides: (trackId: string, overrides: AnalysisOverrides | undefined) => void;
    removeTrack: (trackId: string) => void;
    setSort: (sortOption: SortOption) => void;
    setFilter: (filterOptions: FilterOptions) => void;
    loadToDeck: (deck: 'A' | 'B', track: Track) => Promise<void>;
    playPauseDeck: (deck: 'A' | 'B') => void;
    /** Starts a stopped deck without touching Auto (Auto itself uses this to start the set). */
    startDeck: (deck: 'A' | 'B') => void;
    /** CUE: playing → back to the cue point and pause; paused → set the cue point here. */
    pressCue: (deck: 'A' | 'B') => void;
    /** Parks a deck on a cue point (Auto cueing the next track); doesn't take over from automix. */
    cueDeckAt: (deck: 'A' | 'B', time: number) => void;
    seekDeck: (deck: 'A' | 'B', time: number) => void;
    setDeckTargetBpm: (deck: 'A' | 'B', bpm: number | null) => void;
    setDeckMode: (deck: 'A' | 'B', mode: PlaybackMode) => void;
    setDeckVolume: (deck: 'A' | 'B', volume: number) => void;
    setDeckEq: (deck: 'A' | 'B', band: EqBand, value: number) => void;
    setDeckFilter: (deck: 'A' | 'B', value: number) => void;
    setDeckPitch: (deck: 'A' | 'B', rate: number) => void;
    setCrossfader: (value: number) => void;
    setCrossfaderCurve: (settings: CrossfaderSettings) => void;
    setMasterVolume: (volume: number) => void;
    setReferenceTrack: (trackId: string | null) => void;
    /**
     * SYNC: matches the other deck's playing tempo (or the target BPM). In beat / bar / phrase
     * mode a playing deck also jumps into phase with the other deck, and a stopped one starts
     * in phase on its next beat or bar.
     */
    syncToTarget: (deck: 'A' | 'B') => void;
    setSyncMode: (mode: SyncMode) => void;
    /**
     * Holds every track at one tempo, or lets each play at its own again. The playing deck
     * glides there; a deck whose tempo is moved by hand is left alone until its next track.
     */
    setTempoHold: (hold: Partial<TempoHold>) => void;
    /** Loops `beats` beats from the beat nearest the playhead. */
    setDeckLoop: (deck: 'A' | 'B', beats: number) => void;
    loopIn: (deck: 'A' | 'B') => void;
    loopOut: (deck: 'A' | 'B') => void;
    loopHalve: (deck: 'A' | 'B') => void;
    loopDouble: (deck: 'A' | 'B') => void;
    /** Exits a running loop, re-enters a kept one, or loops 4 bars without one. */
    loopToggle: (deck: 'A' | 'B') => void;
    /** Changes one of a deck's effects, in time with its beat. */
    setDeckFx: (deck: 'A' | 'B', type: FxType, patch: Partial<FxUnit>) => void;
    /**
     * Takes a playing deck out on its next beat: its last beat echoes away and the deck stops.
     * With Auto on, the next track comes in on that beat (then a bar line). In a mix under way
     * the outgoing track falls silent and the mix goes on. Pressed again, it is taken back.
     */
    leaveInEcho: (deck: 'A' | 'B') => void;
    /** Gain knob: dB on top of the automatic loudness trim. */
    setDeckTrim: (deck: 'A' | 'B', trimDb: number) => void;
    setAutomixEnabled: (enabled: boolean) => void;
    setAutomixStatus: (status: string | null) => void;
    /** 'now': at the next phrase line (Mix now). 'end': where the playing track runs out (Auto). */
    triggerAutomix: (timing?: MixTiming) => void;
    /** Hands control back to the user (see releaseAutomix). */
    releaseAutomix: (reason: string) => void;
    /** Changes the queue as it is by then: several edits in a row build on each other. */
    editQueue: (edit: (queue: string[]) => string[]) => void;
    addToQueue: (trackId: string) => void;
    removeFromQueue: (trackId: string) => void;
    moveInQueue: (trackId: string, offset: number) => void;
    /** Queues a track right before another one, or last (null); moves it when it is queued already. */
    placeInQueue: (trackId: string, before: string | null) => void;
    /** Orders the queue for the set's direction, continuing from the playing track. */
    smartOrderQueue: () => void;
    setAutomixDirection: (direction: TempoDirection) => void;
  setMixStyle: (style: MixStyle | BridgeStyle) => void;
    markPlayed: (trackId: string) => void;
    /** The upcoming transition, as the Auto DJ hook previews it. */
    setAutomixNext: (next: NextMix | null) => void;
    /** Moves the next mix's entry by `bars` on the outgoing track (the planner may adjust). */
    nudgeMixStart: (bars: number) => void;
    /** Back to the planner's own choice of entry. */
    resetMixStart: () => void;
    /** Drops the track cued on the idle deck; Auto picks another. */
    skipNext: () => void;
  };
}

const AppContext = createContext<AppContextValue | null>(null);

/** Smallest change worth re-rendering for while automix moves a control. */
const LIVE_CONTROL_STEP = 0.002;
const LIVE_RATE_STEP = 1e-4;

/** A playing deck glides to a held tempo at 1% per second, in steps too small to hear. */
const GLIDE_INTERVAL_MS = 250;
const GLIDE_STEP = 0.0025;

/** The effects' settings are saved this long after their last change. */
const FX_SAVE_DELAY_MS = 500;

/** Decks this close in level count as equally loud when Mix now picks which one to mix out of. */
const SAME_LEVEL = 0.05;

/** The tempo the set is held at; null while every track plays at its own. */
export function heldBpm(state: Pick<AppState, 'hold'>): number | null {
  return state.hold.on ? state.hold.bpm : null;
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [state, dispatch] = useReducer(reducer, initialState);
  const stateRef = useRef(state);
  /** Per deck, the number of the latest `loadToDeck` call; older calls stand down. */
  const loadCounter = useRef<Record<'A' | 'B', number>>({ A: 0, B: 0 });
  stateRef.current = state;

  /** Saves the mixer preferences with `patch` applied to the ones in the store. */
  const savePrefs = useCallback((patch: Partial<MixerPrefs>) => {
    const { crossfaderCurve, syncMode, automix, hold, deckA, deckB } = stateRef.current;
    saveMixerPrefs({ crossfader: crossfaderCurve, syncMode, mixStyle: automix.style, bridge: automix.bridge, hold, fx: { A: deckA.fx, B: deckB.fx }, ...patch });
  }, []);

  /**
   * Any manual control move takes over from automix: the running transition stops, every
   * engine control goes back to what its knob shows, a deck that hadn't come in yet is
   * stopped, and Auto turns off so it doesn't immediately start another one.
   */
  const releaseAutomix = useCallback((reason: string) => {
    const cancelled = cancelTransition();
    if (!cancelled) return;
    dispatch({ type: 'SET_AUTOMIX_NEXT', next: null });
    const current = stateRef.current;
    for (const id of ['A', 'B'] as const) {
      const deck = id === 'A' ? current.deckA : current.deckB;
      setChannelFader(id, deck.playback.volume);
      for (const band of ['low', 'mid', 'high'] as const) setDeckEq(id, band, deck.eq[band]);
      setDeckFilter(id, deck.filter);
    }
    if (!cancelled.incomingStarted) {
      // Nothing of it was heard: stop it and give it back neutral.
      const id = cancelled.incomingId;
      forceStopDeck(id);
      dispatch({ type: 'SET_DECK_PLAYING', deck: id, isPlaying: false });
      setChannelFader(id, 1);
      dispatch({ type: 'SET_DECK_VOLUME', deck: id, volume: 1 });
      for (const band of ['low', 'mid', 'high'] as const) {
        setDeckEq(id, band, 0);
        dispatch({ type: 'SET_DECK_EQ', deck: id, band, value: 0 });
      }
      setDeckFilter(id, 0);
      dispatch({ type: 'SET_DECK_FILTER', deck: id, value: 0 });
    }
    dispatch({ type: 'SET_AUTOMIX_TRANSITIONING', isTransitioning: false });
    dispatch({ type: 'SET_AUTOMIX_ENABLED', enabled: false });
    dispatch({ type: 'SET_AUTOMIX_STATUS', status: `Automix stopped: ${reason}` });
  }, []);

  /** Turns Auto off when the user stops a deck by hand, so it doesn't start one again. */
  const autoOff = useCallback((reason: string) => {
    if (!stateRef.current.automix.enabled) return;
    dispatch({ type: 'SET_AUTOMIX_ENABLED', enabled: false });
    dispatch({ type: 'SET_AUTOMIX_STATUS', status: `Auto off: ${reason}` });
  }, []);

  /** Connects a deck's loop controller to the store, once. */
  const loopsWired = useRef(new Set<'A' | 'B'>());
  const wireLoop = useCallback((deck: 'A' | 'B') => {
    if (loopsWired.current.has(deck)) return;
    loopsWired.current.add(deck);
    const loop = getDeckLoop(deck);
    loop.onChange = () => {
      const region = loop.currentRegion;
      dispatch({ type: 'SET_DECK_LOOP', deck, loop: region ? { ...region, active: loop.isActive } : null });
    };
  }, []);

  /** A loop move by hand takes over from automix (which schedules jumps of its own). */
  const withLoop = useCallback(
    (deck: 'A' | 'B', reason: string, move: (loop: ReturnType<typeof getDeckLoop>) => void) => {
      const deckState = deck === 'A' ? stateRef.current.deckA : stateRef.current.deckB;
      if (!deckState.track) return;
      releaseAutomix(`deck ${deck} ${reason}`);
      wireLoop(deck);
      move(getDeckLoop(deck));
    },
    [releaseAutomix, wireLoop],
  );

  /** Decks playing at the held tempo, and decks whose tempo the user has moved by hand since. */
  const heldDecks = useRef(new Set<'A' | 'B'>());
  const handPitched = useRef(new Set<'A' | 'B'>());
  const glides = useRef<Partial<Record<'A' | 'B', ReturnType<typeof setInterval>>>>({});
  const stopGlide = useCallback((deck: 'A' | 'B') => {
    clearInterval(glides.current[deck]);
    delete glides.current[deck];
  }, []);

  /** Brings a deck to `rate`: at once when it is stopped, gently when it is heard. */
  const glideTo = useCallback((deck: 'A' | 'B', rate: number) => {
    stopGlide(deck);
    const set = (value: number) => {
      setDeckPlaybackRate(deck, value);
      dispatch({ type: 'SET_DECK_PLAYBACK_RATE', deck, rate: value });
    };
    const current = () => (deck === 'A' ? stateRef.current.deckA : stateRef.current.deckB).playback.playbackRate;
    if (Math.abs(current() - rate) < 1e-6) return;
    if (!isDeckEnginePlaying(deck)) return set(rate);
    glides.current[deck] = setInterval(() => {
      const from = current();
      const step = Math.log(rate / from);
      const done = Math.abs(step) <= GLIDE_STEP || !isDeckEnginePlaying(deck);
      if (done) stopGlide(deck);
      set(done ? rate : from * Math.exp(Math.sign(step) * GLIDE_STEP));
    }, GLIDE_INTERVAL_MS);
  }, [stopGlide]);

  // The held tempo reaches the decks: on switching it on or changing it, when a track lands on a
  // deck (or its analysis arrives), and after a mix. Switched off, held decks go back to their
  // own tempo. A running mix sets the tempo itself.
  const deckBpm = (deck: DeckState) => (deck.track && effectiveAnalysis(deck.track)?.bpm) || null;
  const [bpmA, bpmB] = [deckBpm(state.deckA), deckBpm(state.deckB)];
  const { isTransitioning } = state.automix;
  const { on: holdOn, bpm: holdBpm } = state.hold;
  useEffect(() => {
    if (isTransitioning) return;
    for (const [deck, bpm] of [['A', bpmA], ['B', bpmB]] as const) {
      if (!bpm || handPitched.current.has(deck)) continue;
      const rate = holdOn ? holdRate(bpm, holdBpm) : null;
      if (rate !== null) {
        if (!heldDecks.current.has(deck)) {
          // Key lock, so a held track keeps its key.
          heldDecks.current.add(deck);
          setDeckPlaybackMode(deck, 'stretch');
          dispatch({ type: 'SET_DECK_MODE', deck, mode: 'stretch' });
        }
        glideTo(deck, rate);
      } else if (heldDecks.current.delete(deck)) {
        glideTo(deck, 1);
      }
    }
  }, [holdOn, holdBpm, bpmA, bpmB, state.deckA.track, state.deckB.track, isTransitioning, glideTo]);
  useEffect(() => () => (['A', 'B'] as const).forEach(stopGlide), [stopGlide]);

  /** The user moved a deck's tempo: the held one lets go of it. */
  const pitchedByHand = useCallback((deck: 'A' | 'B') => {
    stopGlide(deck);
    heldDecks.current.delete(deck);
    handPitched.current.add(deck);
  }, [stopGlide]);

  /** The decks' playing tempo for the beat-synced effects, and the deck's trim. */
  const deckTempo = (deck: DeckState): number | undefined => {
    const bpm = deck.track && effectiveAnalysis(deck.track)?.bpm;
    return bpm ? bpm * deck.playback.playbackRate : undefined;
  };

  // The engine follows the loaded track: its grid (loops, sync), its loudness (trim) and
  // tempo (effects). Covers an analysis that finishes after the load and a corrected grid.
  useEffect(() => {
    for (const id of ['A', 'B'] as const) {
      const deck = id === 'A' ? state.deckA : state.deckB;
      const analysis = deck.track ? effectiveAnalysis(deck.track) : null;
      setDeckGrid(id, analysis ? trackClock(analysis) : null, analysis?.phrases);
      setDeckAutoGain(id, analysis?.loudness.integratedLufs, deck.trimDb);
    }
  }, [state.deckA.track, state.deckA.trimDb, state.deckB.track, state.deckB.trimDb]);

  useEffect(() => {
    for (const id of ['A', 'B'] as const) {
      const bpm = deckTempo(id === 'A' ? state.deckA : state.deckB);
      if (bpm) setDeckFxTempo(id, bpm);
    }
  }, [state.deckA.track, state.deckA.playback.playbackRate, state.deckB.track, state.deckB.playback.playbackRate]);

  // The saved crossfader law and effect settings, applied once the graph exists.
  useEffect(() => {
    applyCrossfaderCurve(initialState.crossfaderCurve);
    restoreDeckFx('A', initialState.deckA.fx);
    restoreDeckFx('B', initialState.deckB.fx);
  }, []);

  // How the effects are set is remembered, once a drag has settled.
  useEffect(() => {
    if (state.deckA.fx === initialState.deckA.fx && state.deckB.fx === initialState.deckB.fx) return;
    const timer = setTimeout(() => savePrefs({}), FX_SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [state.deckA.fx, state.deckB.fx, savePrefs]);

  // A roll repeats its slice by itself: when its deck stops, so does the roll.
  const [playingA, playingB] = [state.deckA.playback.isPlaying, state.deckB.playback.isPlaying];
  useEffect(() => {
    const { deckA, deckB } = stateRef.current;
    if (!playingA && deckA.fx.roll.on) dispatch({ type: 'SET_DECK_FX', deck: 'A', fx: applyDeckFx('A', 'roll', { on: false }) });
    if (!playingB && deckB.fx.roll.on) dispatch({ type: 'SET_DECK_FX', deck: 'B', fx: applyDeckFx('B', 'roll', { on: false }) });
  }, [playingA, playingB]);

  /** Decks on their way out in an echo, with the timers that see them off. */
  const leaves = useRef<Partial<Record<'A' | 'B', ReturnType<typeof setTimeout>[]>>>({});

  /** The deck gets its channel back: it has left, or it stays after all. */
  const endLeaving = useCallback((deck: 'A' | 'B') => {
    const timers = leaves.current[deck];
    if (!timers) return;
    timers.forEach(clearTimeout);
    delete leaves.current[deck];
    endDeckLeave(deck);
    dispatch({ type: 'SET_DECK_LEAVING', deck, leaving: false });
  }, []);

  /** Switches a deck's effects off: whatever plays there next starts clean. */
  const clearFx = useCallback((deck: 'A' | 'B') => {
    dispatch({ type: 'SET_DECK_FX', deck, fx: releaseDeckFx(deck) });
  }, []);

  const editQueue = useCallback((edit: (queue: string[]) => string[]) => dispatch({ type: 'EDIT_QUEUE', edit }), []);

  const actions: AppContextValue['actions'] = {
    addTracks: useCallback((tracks: Track[]) => {
      dispatch({ type: 'ADD_TRACKS', tracks });
    }, []),

    updateTrack: useCallback((patch: TrackPatch) => {
      dispatch({ type: 'UPDATE_TRACK', patch });
    }, []),

    setTrackOverrides: useCallback((trackId: string, overrides: AnalysisOverrides | undefined) => {
      dispatch({ type: 'SET_TRACK_OVERRIDES', trackId, overrides });
    }, []),

    removeTrack: useCallback((trackId: string) => {
      dispatch({ type: 'REMOVE_TRACK', trackId });
    }, []),

    setSort: useCallback((sortOption: SortOption) => {
      dispatch({ type: 'SET_SORT', sortOption });
    }, []),

    setFilter: useCallback((filterOptions: FilterOptions) => {
      dispatch({ type: 'SET_FILTER', filterOptions });
    }, []),

    loadToDeck: useCallback(
      async (deck: 'A' | 'B', track: Track & { _audioBuffer?: AudioBuffer }) => {
        releaseAutomix(`deck ${deck} loaded`);
        // The deck shows the track on its way; a later load on the same deck takes over the
        // indicator, so a superseded one must not clear it when it finishes.
        const loadId = ++loadCounter.current[deck];
        dispatch({ type: 'SET_DECK_LOADING', deck, track });
        let audioBuffer: AudioBuffer | null = null;
        let waveform: Awaited<ReturnType<typeof ensureWaveform>>;
        try {
          if (isElectronEnvironment()) {
            audioBuffer = await decodeAudioFile(track.filePath);
            await loadAudioBufferToDeck(deck, audioBuffer);
          } else if (track._audioBuffer) {
            audioBuffer = track._audioBuffer;
            await loadAudioBufferToDeck(deck, audioBuffer);
          }
          // The waveform comes from the cache, else from the audio just decoded.
          const decoded = audioBuffer;
          waveform = await ensureWaveform(track, async () => decoded ?? decodeAudioFile(track.filePath));
        } catch (error) {
          if (loadCounter.current[deck] === loadId) dispatch({ type: 'SET_DECK_LOADING', deck, track: null });
          throw error;
        }
        if (loadCounter.current[deck] !== loadId) return;
        const loaded: Track = waveform ? { ...track, ...waveform } : track;

        endLeaving(deck);
        clearFx(deck);
        // A new track starts at its own tempo (a held one is applied as it lands, see above).
        stopGlide(deck);
        heldDecks.current.delete(deck);
        handPitched.current.delete(deck);
        setDeckPlaybackRate(deck, 1);
        setDeckAutoGain(deck, track.analysis?.loudness.integratedLufs);
        wireLoop(deck);
        dispatch({ type: 'SET_DECK_LOOP', deck, loop: null });
        dispatch({ type: 'SET_DECK_PLAYBACK_RATE', deck, rate: 1 });
        dispatch({ type: 'SET_DECK_TRACK', deck, track: loaded });
        if (waveform && !track.waveformData) dispatch({ type: 'SET_TRACK_WAVEFORM', trackId: track.id, waveform });

        setDeckTimeUpdateCallback(deck, (time) => {
          dispatch({ type: 'SET_DECK_TIME', deck, currentTime: time });
        });

        setDeckEndedCallback(deck, () => {
          dispatch({ type: 'SET_DECK_ENDED', deck });
        });
      },
      [releaseAutomix, wireLoop, stopGlide, endLeaving, clearFx],
    ),

    playPauseDeck: useCallback((deck: 'A' | 'B') => {
      releaseAutomix(`deck ${deck} play/pause`);
      // Check ACTUAL engine state, not just React state
      if (isDeckEnginePlaying(deck)) {
        // A hand on the transport takes the set back: Auto would otherwise restart the deck.
        autoOff(`deck ${deck} paused`);
        forceStopDeck(deck);
        dispatch({ type: 'SET_DECK_PLAYING', deck, isPlaying: false });
      } else {
        endLeaving(deck);
        if (playDeck(deck)) dispatch({ type: 'SET_DECK_PLAYING', deck, isPlaying: true });
      }
    }, [releaseAutomix, autoOff, endLeaving]),

    startDeck: useCallback((deck: 'A' | 'B') => {
      if (!isDeckEnginePlaying(deck) && playDeck(deck)) dispatch({ type: 'SET_DECK_PLAYING', deck, isPlaying: true });
    }, []),

    pressCue: useCallback((deck: 'A' | 'B') => {
      const deckState = deck === 'A' ? stateRef.current.deckA : stateRef.current.deckB;
      if (!deckState.track) return;
      if (isDeckEnginePlaying(deck)) {
        releaseAutomix(`deck ${deck} cued`);
        autoOff(`deck ${deck} cued`);
        forceStopDeck(deck);
        dispatch({ type: 'SET_DECK_PLAYING', deck, isPlaying: false });
        const cue = deckState.cuePoint ?? 0;
        seekDeck(deck, cue);
        dispatch({ type: 'SET_DECK_TIME', deck, currentTime: cue });
      } else {
        dispatch({ type: 'SET_DECK_CUE', deck, cuePoint: deckState.playback.currentTime });
      }
    }, [releaseAutomix, autoOff]),

    cueDeckAt: useCallback((deck: 'A' | 'B', time: number) => {
      if (isDeckEnginePlaying(deck)) return;
      seekDeck(deck, time);
      dispatch({ type: 'SET_DECK_TIME', deck, currentTime: time });
      dispatch({ type: 'SET_DECK_CUE', deck, cuePoint: time });
    }, []),

    seekDeck: useCallback((deck: 'A' | 'B', time: number) => {
      releaseAutomix(`deck ${deck} moved`);
      seekDeck(deck, time);
      dispatch({ type: 'SET_DECK_TIME', deck, currentTime: time });
    }, [releaseAutomix]),

    setDeckTargetBpm: useCallback((deck: 'A' | 'B', bpm: number | null) => {
      dispatch({ type: 'SET_DECK_TARGET_BPM', deck, targetBpm: bpm });
    }, []),

    setDeckMode: useCallback((deck: 'A' | 'B', mode: PlaybackMode) => {
      releaseAutomix(`deck ${deck} mode changed`);
      setDeckPlaybackMode(deck, mode);
      dispatch({ type: 'SET_DECK_MODE', deck, mode });
    }, [releaseAutomix]),

    setDeckVolume: useCallback((deck: 'A' | 'B', volume: number) => {
      releaseAutomix(`deck ${deck} fader moved`);
      setChannelFader(deck, volume);
      dispatch({ type: 'SET_DECK_VOLUME', deck, volume });
    }, [releaseAutomix]),

    setDeckEq: useCallback((deck: 'A' | 'B', band: EqBand, value: number) => {
      releaseAutomix(`deck ${deck} EQ moved`);
      setDeckEq(deck, band, value);
      dispatch({ type: 'SET_DECK_EQ', deck, band, value });
    }, [releaseAutomix]),

    setDeckFilter: useCallback((deck: 'A' | 'B', value: number) => {
      releaseAutomix(`deck ${deck} filter moved`);
      setDeckFilter(deck, value);
      dispatch({ type: 'SET_DECK_FILTER', deck, value });
    }, [releaseAutomix]),

    setDeckPitch: useCallback((deck: 'A' | 'B', rate: number) => {
      releaseAutomix(`deck ${deck} pitch moved`);
      pitchedByHand(deck);
      setDeckPlaybackRate(deck, rate);
      dispatch({ type: 'SET_DECK_PLAYBACK_RATE', deck, rate });
    }, [releaseAutomix, pitchedByHand]),

    setCrossfader: useCallback((value: number) => {
      releaseAutomix('crossfader moved');
      setCrossfader(value);
      dispatch({ type: 'SET_CROSSFADER', value });
    }, [releaseAutomix]),

    setCrossfaderCurve: useCallback((settings: CrossfaderSettings) => {
      applyCrossfaderCurve(settings);
      dispatch({ type: 'SET_CROSSFADER_CURVE', settings });
      savePrefs({ crossfader: settings });
    }, [savePrefs]),

    setSyncMode: useCallback((mode: SyncMode) => {
      dispatch({ type: 'SET_SYNC_MODE', mode });
      savePrefs({ syncMode: mode });
    }, [savePrefs]),

    setTempoHold: useCallback((patch: Partial<TempoHold>) => {
      const { hold } = stateRef.current;
      const next = { on: patch.on ?? hold.on, bpm: clampHoldBpm(patch.bpm) ?? hold.bpm };
      handPitched.current.clear();
      dispatch({ type: 'SET_HOLD', hold: next });
      savePrefs({ hold: next });
    }, [savePrefs]),

    setDeckLoop: useCallback((deck: 'A' | 'B', beats: number) => withLoop(deck, 'looped', (loop) => loop.autoLoop(beats)), [withLoop]),
    loopIn: useCallback((deck: 'A' | 'B') => withLoop(deck, 'loop in', (loop) => loop.loopIn()), [withLoop]),
    loopOut: useCallback((deck: 'A' | 'B') => withLoop(deck, 'loop out', (loop) => loop.loopOut()), [withLoop]),
    loopHalve: useCallback((deck: 'A' | 'B') => withLoop(deck, 'loop halved', (loop) => loop.halve()), [withLoop]),
    loopDouble: useCallback((deck: 'A' | 'B') => withLoop(deck, 'loop doubled', (loop) => loop.double()), [withLoop]),
    loopToggle: useCallback(
      (deck: 'A' | 'B') =>
        withLoop(deck, 'loop toggled', (loop) => {
          if (loop.isActive) loop.exit();
          else if (loop.currentRegion) loop.reloop();
          else loop.autoLoop(16);
        }),
      [withLoop],
    ),

    setDeckFx: useCallback((deck: 'A' | 'B', type: FxType, patch: Partial<FxUnit>) => {
      // There is nothing to roll on a stopped deck.
      const { on, ...rest } = patch;
      const change = type === 'roll' && on && !isDeckEnginePlaying(deck) ? rest : patch;
      dispatch({ type: 'SET_DECK_FX', deck, fx: applyDeckFx(deck, type, change) });
    }, []),

    leaveInEcho: useCallback((deck: 'A' | 'B') => {
      if (leaves.current[deck]) return endLeaving(deck);
      const current = stateRef.current;
      const other = deck === 'A' ? 'B' : 'A';
      const [own, next] = deck === 'A' ? [current.deckA, current.deckB] : [current.deckB, current.deckA];
      if (!own.track || !isDeckEnginePlaying(deck)) return;
      const { automix, hold } = current;
      // Both heard: the mix goes on to its end, the outgoing track just isn't in it any more.
      const inMix = automix.isTransitioning && automix.next?.outgoing === deck && next.playback.isPlaying;
      const auto = automix.enabled && !inMix;
      if (!inMix) {
        releaseAutomix(`deck ${deck} echoed out`);
        if (auto) {
          // Not a hand on the wheel: Auto stays on, and plays its next track from here.
          dispatch({ type: 'SET_AUTOMIX_ENABLED', enabled: true });
          dispatch({ type: 'SET_AUTOMIX_STATUS', status: null });
        }
      }
      const nextBpm = next.track && !current.played.includes(next.track.id) && effectiveAnalysis(next.track)?.bpm;
      const handOver = auto && !!nextBpm && !isDeckEnginePlaying(other);
      const { at, until } = leaveDeckInEcho(deck, handOver ? 4 : 1, handOver ? STRETCH_LEAD + 0.05 : undefined);
      dispatch({ type: 'SET_DECK_LEAVING', deck, leaving: true });
      if (handOver) {
        const rate = (hold.on && holdRate(nextBpm, hold.bpm)) || 1;
        setDeckPlaybackRate(other, rate);
        setDeckSemitones(other, 0);
        dispatch({ type: 'SET_DECK_PLAYBACK_RATE', deck: other, rate });
        seekDeck(other, next.cuePoint ?? 0);
        if (playDeck(other, at)) dispatch({ type: 'SET_DECK_PLAYING', deck: other, isPlaying: true });
      }

      const after = (time: number, act: () => void) => setTimeout(act, Math.max(0, time - getMixGraph().ctx.currentTime) * 1000);
      const trackId = own.track.id;
      const gone = () => {
        // Still in the mix it was in: its deck stops with that.
        if (isDeckEnginePlaying(deck)) return void leaves.current[deck]?.push(setTimeout(gone, 100));
        endLeaving(deck);
        clearFx(deck);
      };
      leaves.current[deck] = [after(until + 0.05, gone)];
      if (inMix) return;
      leaves.current[deck]!.push(
        after(at + 0.05, () => {
          forceStopDeck(deck);
          dispatch({ type: 'SET_DECK_PLAYING', deck, isPlaying: false });
          if (auto) dispatch({ type: 'MARK_PLAYED', trackId });
        }),
      );
    }, [releaseAutomix, endLeaving, clearFx]),

    setDeckTrim: useCallback((deck: 'A' | 'B', trimDb: number) => {
      const deckState = deck === 'A' ? stateRef.current.deckA : stateRef.current.deckB;
      setDeckAutoGain(deck, deckState.track?.analysis?.loudness.integratedLufs, trimDb);
      dispatch({ type: 'SET_DECK_TRIM', deck, trimDb });
    }, []),

    setMasterVolume: useCallback((volume: number) => {
      setMasterVolume(volume);
      dispatch({ type: 'SET_MASTER_VOLUME', volume });
    }, []),

    setReferenceTrack: useCallback((trackId: string | null) => {
      dispatch({ type: 'SET_REFERENCE_TRACK', trackId });
    }, []),

    syncToTarget: useCallback(
      (deck: 'A' | 'B') => {
        const current = stateRef.current;
        const other: 'A' | 'B' = deck === 'A' ? 'B' : 'A';
        const deckState = deck === 'A' ? current.deckA : current.deckB;
        const otherDeckState = other === 'A' ? current.deckA : current.deckB;

        const sourceBpm = deckState.track && effectiveAnalysis(deckState.track)?.bpm;
        if (!sourceBpm) return;

        // The other deck's playing tempo (its tempo fader included), else the target BPM.
        const otherBpm = otherDeckState.track && effectiveAnalysis(otherDeckState.track)?.bpm;
        const targetBpm = otherBpm ? otherBpm * otherDeckState.playback.playbackRate : deckState.targetBpm;
        if (!targetBpm) return;
        const rate = targetBpm / sourceBpm;

        releaseAutomix(`deck ${deck} synced`);
        pitchedByHand(deck);
        const mode = current.syncMode;
        const masterPlaying = !!otherBpm && isDeckEnginePlaying(other);
        if (!masterPlaying || mode === 'tempo') {
          setDeckPlaybackRate(deck, rate);
        } else if (isDeckEnginePlaying(deck)) {
          syncDeckPhase(deck, other, mode, rate);
        } else if (playDeckInSync(deck, other, mode, rate)) {
          dispatch({ type: 'SET_DECK_PLAYING', deck, isPlaying: true });
        }
        dispatch({ type: 'SET_DECK_PLAYBACK_RATE', deck, rate });
      },
      [releaseAutomix, pitchedByHand],
    ),

    setAutomixEnabled: useCallback((enabled: boolean) => {
      dispatch({ type: 'SET_AUTOMIX_ENABLED', enabled });
      if (!enabled) dispatch({ type: 'SET_AUTOMIX_STATUS', status: null });
    }, []),

    setAutomixStatus: useCallback((status: string | null) => {
      dispatch({ type: 'SET_AUTOMIX_STATUS', status });
    }, []),

    triggerAutomix: useCallback((timing: MixTiming = 'now') => {
      const current = stateRef.current;
      // The playing deck hands over to the other one. With both playing, the one that is heard:
      // the louder, or of two as loud the one with less left to play. With neither, deck A.
      const playing = { A: isDeckEnginePlaying('A'), B: isDeckEnginePlaying('B') };
      const ownsTheMix = (): 'A' | 'B' => {
        if (playing.A !== playing.B) return playing.A ? 'A' : 'B';
        if (!playing.A) return 'A';
        const gains = crossfaderGainsFor(current.crossfaderCurve, current.crossfader);
        const [a, b] = [current.deckA.playback, current.deckB.playback];
        const lead = a.volume * gains.a - b.volume * gains.b;
        if (Math.abs(lead) > SAME_LEVEL) return lead > 0 ? 'A' : 'B';
        return a.duration - a.currentTime <= b.duration - b.currentTime ? 'A' : 'B';
      };
      // A track that has run out has nothing left to mix out of: the other one simply plays.
      if (!playing.A && !playing.B) {
        const other = current.deckA.playback.ended ? 'B' : current.deckB.playback.ended ? 'A' : null;
        const waiting = other && (other === 'A' ? current.deckA : current.deckB);
        if (other && waiting?.track && !waiting.playback.ended && playDeck(other)) {
          const over = (other === 'A' ? current.deckB : current.deckA).track;
          if (over) dispatch({ type: 'MARK_PLAYED', trackId: over.id });
          dispatch({ type: 'SET_DECK_PLAYING', deck: other, isPlaying: true });
          dispatch({ type: 'SET_AUTOMIX_STATUS', status: `The other track had run out: playing ${waiting.track.title || waiting.track.fileName}` });
          return;
        }
      }
      const sourceDeckId = ownsTheMix();
      const targetDeckId: 'A' | 'B' = sourceDeckId === 'A' ? 'B' : 'A';
      const source = sourceDeckId === 'A' ? state.deckA : state.deckB;
      const target = targetDeckId === 'A' ? state.deckA : state.deckB;
      const sourceAnalysis = source.track && effectiveAnalysis(source.track);
      const targetAnalysis = target.track && effectiveAnalysis(target.track);
      if (!source.track || !sourceAnalysis || !targetAnalysis) {
        dispatch({ type: 'SET_AUTOMIX_STATUS', status: 'Mix: both decks need an analysed track' });
        return;
      }

      // The mix sets both tempos from here on.
      for (const deck of ['A', 'B'] as const) {
        stopGlide(deck);
        handPitched.current.delete(deck);
        if (current.hold.on) heldDecks.current.add(deck);
      }

      if (!isDeckEnginePlaying(sourceDeckId)) {
        playDeck(sourceDeckId);
        dispatch({ type: 'SET_DECK_PLAYING', deck: sourceDeckId, isPlaying: true });
      }

      const sourceTrackId = source.track.id;
      const deckFor = { outgoing: sourceDeckId, incoming: targetDeckId } as const;
      // Controls follow the automation in steps, so they only re-render when it really moves
      // them; values are snapped to the step, so lane end points land exactly.
      const shown = new Map<string, number>();
      const show = (key: string, value: number, step: number, apply: (value: number) => void) => {
        const snapped = Math.round(value / step) * step;
        if (shown.get(key) === snapped) return;
        shown.set(key, snapped);
        apply(snapped);
      };
      let outgoingStopped = false;
      let incomingStarted = false;
      // The status line counts down to the moment the next track is heard, then names the mix.
      const targetName = target.track?.title || target.track?.fileName;
      let planText = '';
      // Mix now while Auto counts down means now, not at the entry chosen for Auto's own mix.
      const chosen = timing === 'now' && current.automix.enabled ? null : current.automix.startBar;
      const startBar = chosen && chosen.trackId === sourceTrackId ? chosen.bar : undefined;
      const choices = { startBar, style: current.automix.style, bridge: current.automix.bridge, holdBpm: heldBpm(current) };
      const plan = startAutomixTransition(sourceDeckId, sourceAnalysis, targetAnalysis, timing, {
        onIncomingStarted: () => {
          incomingStarted = true;
          dispatch({ type: 'SET_DECK_PLAYING', deck: targetDeckId, isPlaying: true });
          dispatch({ type: 'SET_AUTOMIX_STATUS', status: `Mixing → ${targetName} · ${planText}` });
        },
        onOutgoingStopped: () => {
          outgoingStopped = true;
          dispatch({ type: 'SET_DECK_PLAYING', deck: sourceDeckId, isPlaying: false });
          dispatch({ type: 'SET_DECK_VOLUME', deck: sourceDeckId, volume: 1 });
          dispatch({ type: 'SET_DECK_FILTER', deck: sourceDeckId, value: 0 });
          for (const band of ['low', 'mid', 'high'] as const) {
            dispatch({ type: 'SET_DECK_EQ', deck: sourceDeckId, band, value: 0 });
          }
        },
        onFinished: () => {
          dispatch({ type: 'SET_AUTOMIX_TRANSITIONING', isTransitioning: false });
          dispatch({ type: 'SET_AUTOMIX_ACTIVE_DECK', deck: targetDeckId });
          dispatch({ type: 'MARK_PLAYED', trackId: sourceTrackId });
          dispatch({ type: 'SET_AUTOMIX_NEXT', next: null });
          dispatch({ type: 'SET_MIX_START_BAR', startBar: null });
          dispatch({ type: 'SET_AUTOMIX_STATUS', status: `Mixed into ${target.track?.title || target.track?.fileName}` });
        },
        onTick: (rates, lanes, secondsToStart) => {
          if (!incomingStarted) {
            show('countdown', secondsToStart, 1, (seconds) =>
              dispatch({ type: 'SET_AUTOMIX_STATUS', status: `Mixing in ${formatCountdown(seconds)} → ${targetName} · ${planText}` }),
            );
          }
          for (const deck of ['A', 'B'] as const) {
            show(`${deck}.rate`, rates[deck], LIVE_RATE_STEP, (rate) =>
              dispatch({ type: 'SET_DECK_PLAYBACK_RATE', deck, rate }),
            );
          }
          // Once the outgoing deck has stopped its controls are back at neutral; leave them.
          const targets = outgoingStopped ? (['incoming'] as const) : (['outgoing', 'incoming'] as const);
          for (const target of targets) {
            const deck = deckFor[target];
            for (const [control, value] of Object.entries(lanes[target])) {
              if (value === undefined) continue;
              if (control === 'fader') {
                show(`${deck}.fader`, value, LIVE_CONTROL_STEP, (volume) =>
                  dispatch({ type: 'SET_DECK_VOLUME', deck, volume }),
                );
              } else if (control === 'filter') {
                show(`${deck}.filter`, value, LIVE_CONTROL_STEP, (filter) =>
                  dispatch({ type: 'SET_DECK_FILTER', deck, value: filter }),
                );
              } else {
                const band = control as EqBand;
                show(`${deck}.${band}`, eqGainToKnob(eqDbToGain(value)), LIVE_CONTROL_STEP, (knob) =>
                  dispatch({ type: 'SET_DECK_EQ', deck, band, value: knob }),
                );
              }
            }
          }
        },
      }, choices);
      if (!plan) {
        dispatch({ type: 'SET_AUTOMIX_STATUS', status: 'Mix: could not start the transition' });
        return;
      }
      dispatch({
        type: 'SET_AUTOMIX_NEXT',
        next: {
          outgoing: sourceDeckId,
          incoming: targetDeckId,
          outgoingTrackId: sourceTrackId,
          incomingTrackId: target.track!.id,
          timing,
          live: true,
          plan,
        },
      });

      dispatch({ type: 'SET_CROSSFADER', value: 0 });
      dispatch({ type: 'SET_DECK_MODE', deck: 'A', mode: 'stretch' });
      dispatch({ type: 'SET_DECK_MODE', deck: 'B', mode: 'stretch' });
      dispatch({ type: 'SET_AUTOMIX_TRANSITIONING', isTransitioning: true });
      dispatch({ type: 'SET_AUTOMIX_ACTIVE_DECK', deck: sourceDeckId });
      planText = describePlan(plan);
      dispatch({ type: 'SET_AUTOMIX_STATUS', status: `Mixing soon → ${targetName} · ${planText}` });
    }, [state.deckA, state.deckB, stopGlide]),

    releaseAutomix,

    editQueue,

    addToQueue: useCallback(
      (trackId: string) => editQueue((queue) => (queue.includes(trackId) ? queue : [...queue, trackId])),
      [editQueue],
    ),

    removeFromQueue: useCallback((trackId: string) => editQueue((queue) => queue.filter((id) => id !== trackId)), [editQueue]),

    moveInQueue: useCallback(
      (trackId: string, offset: number) => {
        const from = state.queue.indexOf(trackId);
        const to = Math.max(0, Math.min(state.queue.length - 1, from + offset));
        if (from < 0 || from === to) return;
        const queue = [...state.queue];
        queue.splice(to, 0, queue.splice(from, 1)[0]);
        dispatch({ type: 'SET_QUEUE', queue });
      },
      [state.queue],
    ),

    placeInQueue: useCallback(
      (trackId: string, before: string | null) => editQueue((queue) => placeInQueue(queue, trackId, before)),
      [editQueue],
    ),

    smartOrderQueue: useCallback(() => {
      const byId = new Map(state.tracks.map((t) => [t.id, t]));
      const playing = [state.deckA, state.deckB].find((d) => d.playback.isPlaying)?.track;
      const ids = state.queue.filter((id) => byId.get(id)?.analysis);
      const unanalysed = state.queue.filter((id) => !byId.get(id)?.analysis);
      const startId = playing?.analysis && !ids.includes(playing.id) ? playing.id : undefined;
      const candidates = [...(startId ? [startId] : []), ...ids].map((id) =>
        sequencerTrackFromAnalysis(id, effectiveAnalysis(byId.get(id)!)!),
      );
      const order = orderSet(candidates, { startId, direction: state.automix.direction, holdBpm: heldBpm(state) });
      const ordered = order.tracks.map((t) => t.id).filter((id) => id !== startId);
      dispatch({ type: 'SET_QUEUE', queue: [...ordered, ...unanalysed] });
    }, [state.tracks, state.queue, state.deckA, state.deckB, state.automix.direction, state.hold]),

    setAutomixDirection: useCallback((direction: TempoDirection) => {
      dispatch({ type: 'SET_AUTOMIX_DIRECTION', direction });
    }, []),

    setMixStyle: useCallback((choice: MixStyle | BridgeStyle) => {
      const bridge = BRIDGE_STYLES.find(({ style }) => style === choice)?.style ?? null;
      // Songs that don't get in each other's way, or can't be bridged, are blended.
      const style = bridge ? 'blend' : (choice as MixStyle);
      dispatch({ type: 'SET_MIX_STYLE', style, bridge });
      savePrefs({ mixStyle: style, bridge });
    }, [savePrefs]),

    markPlayed: useCallback((trackId: string) => {
      dispatch({ type: 'MARK_PLAYED', trackId });
    }, []),

    setAutomixNext: useCallback((next: NextMix | null) => {
      dispatch({ type: 'SET_AUTOMIX_NEXT', next });
    }, []),

    nudgeMixStart: useCallback((bars: number) => {
      const { next, startBar } = stateRef.current.automix;
      if (!next || next.live) return;
      const from = startBar && startBar.trackId === next.outgoingTrackId ? startBar.bar : Math.round(next.plan.outgoingStartBar);
      dispatch({ type: 'SET_MIX_START_BAR', startBar: { trackId: next.outgoingTrackId, bar: Math.max(0, from + bars) } });
    }, []),

    resetMixStart: useCallback(() => {
      dispatch({ type: 'SET_MIX_START_BAR', startBar: null });
    }, []),

    skipNext: useCallback(() => {
      const { deckA, deckB, automix } = stateRef.current;
      if (automix.isTransitioning) return;
      // The deck the preview would mix into; without a preview, the idle deck beside a playing one.
      const decks = { A: deckA, B: deckB };
      let id: 'A' | 'B' | null = automix.next && !automix.next.live ? automix.next.incoming : null;
      if (!id) {
        const playing = (['A', 'B'] as const).filter((d) => decks[d].playback.isPlaying);
        if (playing.length === 1) id = playing[0] === 'A' ? 'B' : 'A';
      }
      const track = id && decks[id].track;
      if (!id || !track || decks[id].playback.isPlaying) return;
      forceStopDeck(id);
      dispatch({ type: 'MARK_PLAYED', trackId: track.id });
      dispatch({ type: 'SET_DECK_TRACK', deck: id, track: null });
      dispatch({ type: 'SET_AUTOMIX_NEXT', next: null });
      dispatch({ type: 'SET_MIX_START_BAR', startBar: null });
    }, []),
  };

  // Development builds expose the store to the live tests (see e2e/).
  useEffect(() => {
    installTestBridge(() => stateRef.current, actions);
  });

  return <AppContext.Provider value={{ state, actions }}>{children}</AppContext.Provider>;
}

export function useApp() {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useApp must be used within AppProvider');
  }
  return context;
}
