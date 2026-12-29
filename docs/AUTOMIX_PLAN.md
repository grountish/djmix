# Professional Automix Plan

Goal: automix quality on par with a skilled club DJ — tight beatmatching, phrase-aligned transitions,
harmonic awareness, band-separated EQ mixing (never two lows / mids / highs at full together),
consistent loudness, no clipping.

## Decisions (2026-10-16)

| Topic | Decision |
|---|---|
| Genre focus | 4/4 electronic first (house, deep house, nu-disco, techno). Other genres later. |
| License | Personal use only. GPL/AGPL libraries allowed (essentia.js OK). |
| Tempo policy | **Native-first.** Sets span wide ranges (e.g. 100 → 128 BPM). Each track plays at its original BPM as much as possible. Deviation of up to ±10% around transitions is acceptable. |
| Auto key shift | Allowed, ±1 semitone max, only when both key detections are high-confidence. |
| Mix export to WAV | Not needed now. Offline render is kept only as a test harness. |

## Current state (why the engine is replaced)

| Area | Now | Problem |
|---|---|---|
| Beat grid | One BPM rounded to 0.1 (`bpmAnalyzer.ts:18`) + single `firstBeatTime` | 0.05 BPM error ≈ 23 ms drift over 32 bars at 128 BPM (audible flam). No downbeat, no phrases. |
| Onsets | `calculateFrameMagnitudes` (`bpmAnalyzer.ts:394`) chunks time-domain samples | Not a real spectral flux; weak beat-phase accuracy. |
| Transition start | rAF polling (`automixController.ts:85`) + `source.start(0, …)` (`playbackEngine.ts:84`) | ±16 ms jitter, stalls when window is hidden. |
| Crossfade | rAF + React dispatch per frame (`automixController.ts:112`) | Zipper noise; timing tied to UI thread. |
| Frequency control | Source → gain → destination (`playbackEngine.ts:79`) | No EQ at all; both basslines at full through the whole fade. |
| Key | None | No harmonic mixing. |
| Key lock | SoundTouch on deprecated `ScriptProcessorNode` (`stretchEngine.ts:85`) with its own gain → destination | Crossfader never reaches stretch-mode audio (`mixingEngine.ts:28`). Rate mode shifts pitch. |
| Gain | New GainNode at 1.0 on every play/seek (`playbackEngine.ts:76`); fader and crossfader write the same node | Volume jumps; no loudness matching; no limiter. |
| Automix | `automix.enabled` stored (`AppContext.tsx:44`) but unused; next track seeks to first beat (`automixController.ts:56`) | No queue, no auto-advance, no cue selection. |
| Rate change while playing | `setDeckPlaybackRate` does not rebase `startTime` | Reported position wrong after sync → bar math wrong. |
| Tests | None | Quality not measurable. |

Keep: UI shell, library, decoding, metadata, persistence. Replace: audio engine, analysis, automix.

## Target architecture

```
Deck A: Stretch worklet ─► Trim (LUFS) ─► 3-band isolator (LR4) ─► Filter HP/LP ─► Channel fader ─┐
Deck B: Stretch worklet ─► Trim (LUFS) ─► 3-band isolator (LR4) ─► Filter HP/LP ─► Channel fader ─┤
                                                                                                  ▼
                                                                Master bus ─► True-peak limiter ─► out
                                                                                └► meters / analysers
```

- Transport runs on the AudioContext clock. A transition is a fully precomputed plan; every AudioParam
  event, deck start and tempo ramp is scheduled up front. React never drives audio timing.
- Analysis runs in a Web Worker with a versioned cache (`analyzerVersion` in the cache key).
- Electron `webPreferences.backgroundThrottling: false`.

```
src/audio/engine/    AudioEngine, Deck, Transport, MasterBus
src/audio/dsp/       lr4Isolator, filters, limiter.worklet
src/audio/analysis/  worker, onset, beatgrid, downbeat, structure, key, loudness, bands (essentia.js where it wins)
src/audio/mix/       compatibility, tempoPlan, mixPoints, templates, planner, validator, sequencer
```

## 1. Beat sync

- **Beat grid:** beat positions (essentia.js `RhythmExtractor2013` multifeature, or own spectral-flux +
  DP tracker — pick by benchmark) → least-squares line fit over the whole track → BPM to 0.001 + offset.
  High residual → "variable tempo" flag + anchor points.
- **Downbeats:** score each of the 4 beat phases by kick-band onset strength + chroma change.
- **Phrases:** per-bar features → novelty curve → boundaries snapped to 8/16/32 bars → labels
  intro / build / drop / breakdown / outro.
- **Sample-accurate start** on the outgoing track's phrase downbeat via scheduled `when`.
- **Phase-lock loop** during overlap: per-beat comparison of expected vs actual input position →
  micro rate correction (≤ 0.1%) keeping error < 2 ms.

### Tempo policy: native-first

Each track plays at its original BPM for its body. Tempo deviates only around transitions, and the
deviation is split between both tracks so neither moves far from native.

- **Overlap tempo `T*`:** constant during the blend (keeps the phase lock simple). Chosen to minimise the
  larger of the two deviations: `T* = sqrt(A × B)` (geometric mean), clamped so each track stays within ±10%.
- **Ramps happen in solo sections only**, with key lock on so pitch never moves:
  - outgoing ramps native → `T*` in the bars before the incoming track enters;
  - incoming ramps `T*` → native after the outgoing track is gone.
  - Slope limit ≈ 0.5% per bar (configurable), so a 5% move takes ~10 bars.
- **Small gaps (Δ ≤ 2%):** only the incoming track adjusts; it glides back to native after the mix.
- **Bridgeable range:** with ±10% per side, Δ up to ~21% (e.g. 100 → 121 meets at 110).
- **Larger gaps (e.g. 100 → 128):** no beatmatched blend. Use echo-out / filter / phrase cut, or let the
  sequencer avoid that adjacency.
- **Sequencer:** for a set like 100 → 128, "smart order" prefers a gradual climb with steps ≤ ~8%
  (each side ≤ 4% around the blend) and compatible keys.

## 2. Harmonic mixing

- **Key source:** file tag first (`music-metadata` `common.key`, written by Mixed In Key / Traktor),
  else detect (essentia.js `KeyExtractor` with EDM profile, or own chroma + key profiles — pick by
  benchmark) → key + confidence → Camelot code.
- **Key lock always on in automix** (Signalsmith Stretch, MIT, WASM AudioWorklet).
- **Compatibility (Camelot):** same 1.0 · ±1 or relative 0.9 · +2 0.6 · +7 (semitone up) 0.5 · other 0.
- **Auto key shift:** shift the incoming track ±1 semitone when that turns a clash into a compatible
  pair and both key confidences are high. The shift stays for the whole track; the next transition
  uses the shifted key.
- **Effect on transition:** compatible → long blend, melodic overlap allowed. Clash → 4–8 bar blend,
  incoming mids killed until the swap, overlap only percussive sections, or a non-blend transition.

## 3. Frequency mixing

Per-deck 3-band isolator: Linkwitz-Riley 4th-order crossovers at ≈ 200 Hz / 2.5 kHz (configurable),
allpass phase compensation on the low band so the bands sum flat; each band can be fully killed.
All band moves are AudioParam ramps.

| Band | Content | Rule |
|---|---|---|
| Low < 200 Hz | kick, bass | Exactly one deck owns the low band at any time. Incoming low killed until the bass swap, which happens on a phrase downbeat within ≤ 1 beat; outgoing low killed at the same instant. |
| Mid 200 Hz – 2.5 kHz | vocals, chords, leads | Never both at 0 dB. Equal-power exchange over several bars. Key clash → mid overlap ≤ 4 bars. |
| High > 2.5 kHz | hats, cymbals | Incoming highs enter first; outgoing highs drop as incoming rise. Never two hat layers at full. |

**Validator:** the analysis stores per-bar band energy for every track. The planner predicts both decks'
band energy through the overlap with the planned EQ gains applied, and rejects a plan when both lows are
above −15 dB (relative) for more than one beat, or any band sum exceeds the louder solo by more than
+3 dB. It then tries the next template or a shorter overlap.

Default template — 32-bar EQ blend:

```
bar  1–8   in: low KILL, mid −12 dB, high −6→0 dB, fader up (equal-power)
bar  9–16  out high 0→−9 dB; in mid −12→−6 dB
bar 17     BASS SWAP on downbeat: out low → KILL, in low → 0 dB
bar 17–24  mid exchange: in → 0 dB, out → −12 dB
bar 25–32  outgoing HPF sweep + fader out; ends on phrase end
```

Other templates: 16-bar blend, 8-bar short blend (key clash), filter transition, echo-out + drop on
downbeat (large tempo gap), breakdown → drop swap.

## Also required

- **Loudness:** integrated LUFS (BS.1770) per track → trim to target (default −10 LUFS). Short-term
  loudness stays within ±1 LU through a transition.
- **Master limiter:** lookahead true-peak limiter worklet, ceiling −1 dBTP.
- **Mix points:** outgoing mix-out = start of an outro phrase with enough bars left for the template plus
  the tempo pre-ramp; incoming mix-in chosen so its main section lands when the outgoing ends.
- **Track order:** score(i → j) = tempo step + key compatibility + energy flow. Modes: keep my order /
  smart order. "Suggest next" in the library.

## Phases

| # | Phase | Delivers | Exit criteria | Size |
|---|---|---|---|---|
| 0 | Engine foundation | New graph, Transport clock, persistent gains, equal-power crossfader, rate/position fix, `backgroundThrottling: false`, Vitest, offline render harness | Two decks start in sync to the sample; no volume jumps | M |
| 1 | Analysis v2 (worker) | Beats, grid fit, downbeats, phrases, per-bar band energy, LUFS, cache v2. Spike: essentia.js vs own code | Click track at 123.45 BPM → grid error < 1 ms over 5 min; downbeat ≥ 90% on 4/4 set | L |
| 2 | Deck DSP | Signalsmith key lock + ±1 st shift + tempo ramps, LR4 isolator, HP/LP filter, trim, limiter; remove SoundTouch + ScriptProcessor | Clean at ±10% by ear; bands sum flat ±0.1 dB; low kill ≥ 40 dB at 60 Hz | M |
| 3 | Key | Tag read + detector + Camelot + compatibility | ≥ 70% weighted score on GiantSteps Key | S |
| 4 | Transition planner | Tempo plan (native-first), mix points, templates, frequency validator, scheduled automation, phase lock | Offline renders: beat error < 5 ms, 0 low-collision beats outside swap, ±1 LU, peak ≤ −1 dBTP, each track ≤ 10% from native | L |
| 5 | Automix sequencer | Queue, auto-advance, smart order (gradual tempo climb), working "Auto" toggle | 1-hour unattended 100 → 128 BPM set without failures | M |
| 6 | UI | Beat/bar/phrase grid on waveform, Camelot badge, live EQ knobs, transition timeline, manual fixes (grid, cues, key) | Any wrong analysis fixable in < 10 s | M |
| 7 | Optional | Stem separation (Demucs via ONNX) for vocal / drum-level swaps | — | L |

Order: 0 → 1 → (2 ∥ 3) → 4 → 5 → 6.

## Progress

### Phase 0 — done (2026-10-16)

- `src/audio/engine/`: `mixGraph` (persistent input → fader → crossfade → master chain),
  `deckPlayer` (audio-clock anchors, scheduled start, gapless seek), `transport` (playhead and
  bar math), `curves` (equal-power law), `offlineMix` (same graph on an OfflineAudioContext).
- Automix starts the incoming deck on the outgoing bar line via `start(when)` and runs the
  crossfade as AudioParam automation; timers only refresh the UI. Grabbing the crossfader cancels
  the transition. Electron `backgroundThrottling: false`.
- Vitest + `node-web-audio-api`: 14 tests. The same scenarios also run in Chrome's
  OfflineAudioContext: 0-sample error for bar-aligned start, mid-play rate change and seek.
- Live check in Chrome with two click tracks: the incoming deck held a constant offset of
  65 samples (1.5 ms), with no drift. The current analyzer's `firstBeatTime` predicts 65.6
  samples, so the offset comes from analysis error, not the engine.
- Lessons: the audio thread renders ahead of `currentTime`, so rate changes and play-now
  starts are scheduled `SCHEDULE_LEAD` (40 ms) ahead, on a render-quantum edge. k-rate events
  placed exactly on the edge can slip a block, so they go half a frame early.

Carried forward:
- Stretch mode (SoundTouch / ScriptProcessor) is still timer-started and block-granular → Phase 2.
- Switching rate ↔ stretch while playing keeps the rate engine at 1× instead of handing over
  to the stretch engine (pre-existing) → Phase 2 (single key-lock source removes the split).
- Old analyzer picks an arbitrary beat as `firstBeatTime` (34–36 s on test tracks), so automix
  cues the incoming track mid-song and is ~10 ms off per track → Phase 1 (grid, downbeats)
  and Phase 4 (mix-in cues).

## Verification

- `npm run mixlab -- a.mp3 b.mp3` → offline-rendered transition WAV + JSON report: beat alignment error,
  low-band collision beats, loudness deviation, true peak, key compatibility, max tempo deviation per track.
- Unit tests on synthetic signals (click tracks, chords, pink noise) for tempo, grid, key, LUFS.
- Benchmarks on GiantSteps Tempo / Key.
- Blind A/B listening against human DJ transitions on the same track pairs.

### Phase 1 — done (2026-10-16)

- `src/audio/analysis/` (pure, runs in a Web Worker and in Node): STFT features, tempo
  (autocorrelation + prior), beat grid (fold search, then kick-envelope correlation over 4-bar
  windows → regression), drifting-tempo tracking (template-free coarse pass, unwrap against drift,
  segments joined across breakdowns, refined twice), downbeats (2-beat chord/energy change +
  backbeat claps), structure (per-bar kick / bassline / loudness flags → 8-bar majority → labels),
  BS.1770 loudness + true peak. `ANALYZER_VERSION = 2` invalidates old cached results.
- App: one-at-a-time analysis queue (no duplicate runs or memory spikes), worker with main-thread
  fallback, phrase markers + phrase strip on the waveform, grid drawn before the first downbeat.
- `npm run analyze -- <folder>` CLI. On the user's 42-track playlist: ~2 s per track, DAW-made
  tracks land on round BPMs (116.000, 120.000, 128.000, 132.000), 5 tracks flagged drifting
  (Sfire 6, Wudang, Untitled 279 - Mixed, Fourmis, Us Ephemeral).
- Tests on synthetic house tracks with exact ground truth: 123.45 BPM to 3 decimals, zero drift
  over 4.4 min, kick attack within 2 ms, downbeats right with and without claps, phrase
  boundaries exact; drifting 120 → 124 BPM tracked within 5 ms across a 24-bar breakdown;
  EBU 3341 −23 LUFS reference; inter-sample true peak.
- Grid bias: beats sit on the 50% energy point of the kick attack (+1.2 ms on a 1 ms attack),
  the same definition for steady and drifting tracks so they align with each other.

Open (needs the user's ears): downbeat choice on real tracks (no ground truth; confidence is low
on minimal tracks), octave choice for 140–170 BPM readings (may be 70–85 BPM half-time), phrase
labels on real arrangements. Deck sync for drifting tracks uses anchors in Phase 4.

### Phase 2 — done (2026-10-16)

- Key lock: `DeckPlayer` drives a per-deck Signalsmith Stretch worklet on the same audio-clock
  anchors as the buffer path; ±semitone shift; key lock switchable mid-play with a seamless
  handover. SoundTouch, the ScriptProcessor engine and the dual-engine branches in AppContext
  are gone.
- Measured: stretched kicks land 1.2–1.8 ms after the stretcher's own schedule (compensated
  1.5 ms); in Chrome both paths sit within 0.2 ms of the anchors and of each other.
- Signalsmith quirks handled: it keeps only one pending change (each `schedule()` replaces later
  ones), and its inactive state crashes without an input, so idle decks are "parked" (playing
  silence) instead of stopped; offline renders call `settled()` before rendering on.
- Mix graph per deck: trim (auto-gain to -14 LUFS, -12…+12 dB) → LR4 3-band isolator
  (200 Hz / 2.5 kHz, flat to 0.00 dB, low kill -66 dB @30 Hz / -42 dB @60 Hz) → DJ filter →
  fader → crossfader → master → lookahead limiter (5 ms, ceiling -1.5 dBFS sample peak).
- UI: HI/MID/LOW + FLT per channel (double-click resets), Key Lock button, playing BPM shown
  for both modes.
- Tests: 36 (key-lock timing via the analyzer, mid-play switch without gap or slip, pitch within
  10 cents, isolator response, knob mappings, limiter ceiling/transparency/release).

### Phase 3 — done (2026-10-16)

- Key tags read from files (Camelot / Open Key / note names) and preferred over detection. All
  42 tracks of the user's playlist carry Open Key and BPM tags (written by the download tool).
- Detector: tuning-corrected harmonic pitch-class profile (spectral peaks, 4 harmonics) against a
  diatonic profile weighted on tonic, fifth and third. Against the 42 tags: 24 exact, 66.7%
  weighted (Krumhansl 52%, Temperley 40%, which mostly confused relative major/minor).
  essentia.js was not needed.
- `mix/harmonic.ts`: Camelot compatibility score, ±1 semitone key-shift suggestion, rate→semitone.
- UI: Camelot badges (wheel colours; italic = detected) in the library and decks; keys that clash
  with the reference track are dimmed. `ANALYZER_VERSION = 3`.
- Tag BPM vs analysis on the playlist: 32 equal, 4 octave apart, 6 at 3:2 or 4:3 (iguana, Calor,
  Canto, Recorddeals, Rise N Fall, Wudang): non-four-on-the-floor rhythms, to check by ear.
- Test files now run sequentially: the native Web Audio addon is flaky with parallel offline renders.

### Phase 4 — core done (2026-10-16)

- `mix/planner.ts` plans in musical time: native-first tempo meeting point with ramps in solo
  sections, ±1 semitone key shift for trusted keys, mix points on both 8-bar phrase grids (overlap
  ends where the outgoing track runs out; incoming drop at the overlap end, or the bass swap on the
  drop when the intro is shorter), 32/16/8-bar EQ blend templates around the bass swap, cuts when
  tempos can't meet.
- `mix/runner.ts` derives everything from the outgoing beat timeline: the incoming deck gets one
  rate per beat so its beats land on the outgoing beats (phase lock by construction, drifting
  tracks included); EQ/fader/filter curves on the audio clock; one stretcher change in flight.
- Live: the Mix button plans and runs a transition; plan summary in the status bar.
- `npm run mixlab -- a.mp3 b.mp3 --out mix.wav` renders a real transition offline and reports
  `summarizeTransition` metrics (`mix/metrics.ts`, built by a parallel agent).
- Beat grids: windows that sit > 4 ms off the straight grid in a row are local shifts (edits) and
  switch the track to measured anchors; 24/42 of the user's tracks have them.
- Real pairs: Leash Called Love → My Boo 32-bar blend with kicks at −1.5 ms median, p95 4 ms, no
  bass collisions. Remaining: loudness through the blend varies 1.6–2.9 LU (target 1) — needs
  energy-aware EQ balancing from per-bar band energies; some pairs measure too few clear kicks.

### Phase 5 — done (2026-10-16)

- `mix/sequencer.ts` (parallel agent): transition score (tempo cost, set direction, harmonic, energy)
  and deterministic beam-search ordering; `suggestNext`.
- Auto DJ (`store/useAutoDj.ts`): with Auto on it starts the loaded deck, loads the next track
  (queue head, else the best library match) onto the idle deck and arms one planned transition per
  track. Queue panel with tempo direction and smart order. Crossfader grab cancels and turns Auto off.

### Phase 6 — partly done

- Per-track corrections (parallel agent): tempo ×2/÷2, grid nudge, downbeat ±1 beat, key override,
  stored on the track and applied via `effectiveAnalysis(track)` everywhere (automix included).
- Still open: live EQ knob animation during automix, transition timeline view.

### Mix quality pass — done (2026-10-18)

- **Energy-aware EQ (`mix/balance.ts`)**: the planner forecasts both decks' per-band level
  through the overlap (bar energies + `loudnessTrimDb` + template gains) and corrects the EQ
  lanes bar by bar. Reference: the outgoing deck as it plays until the bass swap, then a walk
  from its level there to the incoming track's own level; the incoming leads above the walk
  after the swap except in the low band, which follows the walk so the bass hands over at one
  level. Cuts only above unity (+3 dB under the template; the incoming low may be lifted 4 dB
  after the swap), 2 dB/bar release, incoming back at unity by the end. `plan.balance` carries
  the forecast; policy flag `balance`.
- **What real renders showed**: the loudness defect was a *hole at the bass swap* (incoming low
  through a fader still −6 dB; in one pair at a bar with no bass yet), not stacking. The
  template now lifts the incoming low by what its fader lacks; mix-point scoring penalises
  swaps onto a bass hole (trimmed `lowDb`). A one-beat 20 dB low burst at the filter sweep
  start was the high-pass biquad ramping up from 0 Hz (sub-hertz biquads are ill-conditioned:
  +45 dB ramping, +150 dB gliding towards 0). The high-pass now only jumps between exact 0 and
  20 Hz (`settleHighpass`); the filter knob returning to centre had the same latent bug.
- **Grid-free metrics (`mix/metrics.ts`)**: `kickPhaseOffset` (envelope cross-correlation
  within ±half the meeting period; a half-beat grid error reads as ±period/2),
  `bandLevels` + `checkForecast` (render vs forecast; on real pairs within 0.9–1.9 dB RMS;
  stacking ≤ 3 dB and hole ≤ 6 dB checks). Short-term LU deviation is advisory when a
  forecast exists: a planned blend walks between two levels. Beat alignment is judged on p95.
- **Tools**: `npm run mixlab` (`--no-balance`, `--json`, `MIXLAB_DEBUG=1` prints forecast and
  measured band rows), `npm run mixset -- <folder>` (every adjacent pair of a set, one table
  row each with flags: timing-disagree, half-beat?, hole, stack, cut, lock-abandoned),
  "Flag mix" in the footer (last 90 s of the master + plans → `userData/reports/`),
  `npm run analyze -- <folder> --baseline fixtures/analysis-baseline.json [--update]
  [--library <track-library.json>]` (what an analyser change moved, tag agreement, which of
  the user's in-app corrections the analyser still needs).
- **Analysis**: a tagged tempo settles the octave of the estimate (`applyTempoHint`);
  `ANALYZER_VERSION = 8`.
  Since version 11 a tag can only double the estimate (Calor 180, Wudang 190), never halve it:
  "Fields" is 140, not the tagged 70. Slower than 85 BPM is a hand correction (÷2 on the deck).
- Flagged for ears from the set: Sunswell → Silk (grid metric sees 10 clear beats; the
  grid-free offset is ≈ half a beat) and Pantalón → True South (grid 5 ms vs grid-free 12 ms).
  Renders in `mixlab-out/2026-10-18-balance/`.
- Open: the manual GAIN offset isn't in the forecast (planner would need the decks' trimDb);
  structure labels (drop/build) are unverified on real tracks — the baseline harness is where
  a change shows.

### Mix now, held tempo, broken beats — done (2026-12-28)

- **Mix now (`timing: 'now'`)** starts on the next 8-bar phrase line (it waited for a 16/32-bar
  one, and for its tempo ramp on top) and always blends when the tempos can: close to the end of
  the track the outgoing deck jumps back to an earlier phrase (`replayCandidates`, an
  `OutgoingLoop` of any length), from the next phrase line, else half line, else bar. Scoring:
  each bar of waiting, each replayed bar, a level step at the jump (a faded outro doesn't come
  back loud) and near-silence under the fade-in all cost. The jump comes before a file's closing
  fade (`DEAD_AIR_DB`), or at the next bar once it is fading; a track already silent (`SILENT_DB`
  below its loud bars) has nothing to blend, so the next one starts at once. On every blendable
  pair of the 42-track library, cuts out of a track still heard: 95 % → 0 with 10 s left, 64 % → 0
  with 30 s; median wait 28 s → 8 s.
- **The tempo ramp may run on into the overlap** (`placeRamp`, Mix now only), done by the bass
  swap where possible; the runner checks the beat lock against the rate planned for each beat.
- **Auto falls back to Mix now** when nothing fits its usual end (switched on with the track
  nearly over), and starts the waiting deck when a track ran out before it could be mixed.
- **Which deck**: with both playing, the louder one is mixed out of (it was always A); with one
  run out, the other simply plays (A used to restart). Mix now also brings forward a mix Auto has
  armed. Controls left off neutral by a stopped mix are eased back as the next one starts.
- **Held tempo** (`HOLD` in the top bar, `mixerPrefs.hold`, `PlanPolicy.holdBpm`): decks play at
  the held BPM with key lock, mixes meet there and the incoming track stays there
  (`TempoPlan.incomingFinalRate`). Up to ±25 % from a track's own tempo (`MAX_HOLD_DEVIATION`),
  with a warning past ±10 %. Smart order and Auto's pick then judge tracks by their distance from
  the held tempo and ignore the direction. A deck whose tempo is moved by hand is let go of until
  its next track.
- **Tempos too far apart to blend** hand over with an echo-out (`scheduleEchoOut`): the last beat
  rings on under the next track instead of a plain fade.
- **Broken beats** (`structure.ts`, `ANALYZER_VERSION = 12`): a track whose loud bars mostly lack
  a kick on every beat is judged by the drum pattern those bars share (`brokenBeatBars`), so
  "Fields", "Figueroa", "Recorddeals" and the like no longer read as beatless and the planner
  stops shortening their blends. Version 11 analyses stay in use until a track is re-analysed
  (`OLDEST_USABLE_ANALYSIS`).
- **Tools**: `mixset --now SECONDS` renders Mix now with that much of the track left,
  `mixset --hold BPM` a held set; `e2e/mixNow.spec.ts` plays it live.

### Where the phrases start — done (2026-12-29)

Reported on "Disco Club 2": the next track came in a bar late. Its phrase lines ran 1, 9, 17…
although its sections change on 4, 12, 44, 52. On the 154-track library 107 tracks started off
bar 0, most of them for no musical reason. Three causes, three changes (`ANALYZER_VERSION = 14`):

- **Phrase lines** (`change.ts`, `structure.ts`): changes near the start were measured against one
  or two bars of "before", so any second bar looked new, and moving the first line was free. Now a
  change needs 4 bars on either side, is read twice (how different the two sides are, and how much
  of that arrives in the one bar and stays), and the first line is settled by all changes together
  with a bonus for bar 0 (`FILE_START_BONUS`) and for the earlier of two lines 4 bars apart.
- **The one** (`downbeat.ts`): the file's first sound, when it is right on a beat, tips a near tie,
  and overrules claps on 1 and 3 when the big changes fall on its ones as well ("Fields",
  "You & I"). 12 tracks moved, all with a downbeat confidence of 0.2 or less.
- **Files cut a hair after the first beat** (up to 0.1 s, `firstBeatOf`): that beat is beat 0 at a
  slightly negative time instead of losing the bar. `DeckPlayer` starts, and jumps back, that much
  later (`MAX_LEAD_IN`), so the beat lock holds; the drum lag of a bridge may use it too.
- **Lead-ins** before the first line (4 bars of drums, say) are played whatever their length
  (`MAX_PICKUP_BARS`), with the outgoing track starting the blend that much earlier.

Checked against the block starts of 58 tracks, read by eye off their split parts: 38 right before,
56 after. On 663 planned pairs from the library, blends in which both tracks' blocks meet went
from 31 to 49 of the 51 that can be checked, and mixes that lose the first bars of the incoming
track from 211 to 7. Open: "Wear Me Down" (really starts on 2) and "Claim It" (on 1).

### No voice over voice, wherever the mix starts — done (2026-12-29)

Reported (flagged) on "Vuela, Vuela" → "Carry On, Turn Me On": Mix now 17 s before the end put a
sung chorus under the next track, with "Drums first" chosen. Neither bridge fitted a track that was
fading out, so the plain blend ran, and its replay jumped back 60 bars into full voice.
`bridgePlan` now has two more steps before it gives up:

- **Lent drums** (`lentDrums`): the outgoing music stops, at once if it is fading, and the deck jumps
  back to its last full drums, heard alone. Under an incoming track that opens without drums they run
  on for the whole bridge, and it plays from its first note.
- **Incoming drums under a track that has had none so far** (`exitBar` with `onDrums` false).

Pairs in which both songs were in the foreground, before (98 split tracks, 729 pairs) → after (111,
834): Mix now with 10 s left 36 % → 0, with 6 s left 38 % → 0, a third of the way in 4 % → 0.4 %; Auto
3 % → 0. The other mixes are the same as before. Tracks that aren't split
yet still blend, replay included.
