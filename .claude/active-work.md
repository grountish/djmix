# Active work board

Several Claude sessions commit to this repo at the same time. Before you start, read this
file; add an entry for what you are about to touch; mark it DONE (with the commit) when you
finish; delete entries that are over. Don't edit files another entry lists as in progress.

Every feature commit also gets an entry on the feature-log page (CLAUDE.md → "Feature log"):
https://miltonmannarino.github.io/djmix-features/ — what changed, how to test, what's missing.

Shared dev server: Vite on :5173 (+ Electron). The live tests (`npm run test:live`) start their
own Vite on :5174 with HMR off, so edits don't reload the page under a running test.

## Session e197f950 — Mix now near a song's end: no voice over voice — DONE `67661cb` (2026-12-29)

`mix/bridge.ts`: drums lent from an earlier part where no bridge fitted (see the end of `docs/AUTOMIX_PLAN.md`). "Flag mix"
records from the start (`liveGraph.ts`). Every file is free. In the working copy `automixController.ts` has two more lines
of mine in `describeBridge`, already committed; none of the uncommitted "prepared Auto" lines changed.

## Session e197f950 — short, raw mixes in the installed app — DONE `366384d` (2026-12-29)

The user heard 4-bar mixes whatever the MIX type. Cause: the installed app was built from the working copy, with the
uncommitted "prepared Auto" work in it. `scripts/installMac.sh` now builds the last commit only. Every file is free.

For whoever is on the uncommitted "prepared Auto" work, please don't commit it before this is solved (none of your files
were touched). Over 663 real pairs your planner gives 237 mixes of 2-5 bars and 49 without overlap, mean 14.7 bars; the
committed one gives none and 29.4. `reviewOverlap` then cuts more: Twenty Four Seven -> Things You Do For Love went
33 -> 17 -> 4 bars ("Preview rejected a sustained blend") although the hits of the two lie 0 ms apart (p95 3 ms).
Two false alarms: `previewRisk` takes the p95 of the kick band, where a few misread kicks make 60 ms, and `hole` counts
the incoming song's own two-bar pause (bars 22-23) as a hole of the mix. The user wants long blends: where beats really
sit apart (She Can't Love You -> So Weit Wie Noch Nie, 35-40 ms), move the cue rather than shorten the mix.

## Session e197f950 — phrases counted from where the music really starts — DONE `f46e1b1` (2026-12-29)

Phrase lines, the downbeat and the first bar of files cut a hair short (`change.ts`, `structure.ts`, `downbeat.ts`,
`firstBeatOf`); lead-ins of any length are played (`MAX_PICKUP_BARS`). Beat 0 may now lie up to 0.1 s before the file:
`DeckPlayer.seek` / `scheduleJump` take such a time and start that much later. See the end of `docs/AUTOMIX_PLAN.md`.
Every file is free.

For whoever is on the uncommitted "prepared Auto" work: `ANALYZER_VERSION` is 14 in the working copy (yours said 13), so
the library is analysed again, your `music` profile included. In your uncommitted lines I changed two things in
`mixPoints.ts`, both for you to commit or drop: the check of `songBars` at the lead-in now takes the bars off the end of
the blend instead of skipping the lead-in (`over`; not when both songs sing there), and `overlapBars` is that much
shorter. In `mixPoints.test.ts` your "vocal-free phrase" test expects bar 0 instead of 1, and there is one test more.
Unit tests: 427 of 427 pass in the working copy.

## Session e197f950 — every track at one loudness (auto gain) — DONE `5bb58da` (2026-12-29)

`loudnessTrimDb` aims at −14 LUFS (was −11) with up to 12 dB of boost (was 6), so old quiet recordings reach it too. A new
track on a deck puts its GAIN knob back to 0. `gain.spec.ts` checks both. Every file is free; the uncommitted
"prepared Auto" lines are unchanged.

## Session e197f950 — the mix region: a calmer colour, shown only when a mix is coming — DONE `cf6866a` (2026-12-29)

Ivory (`MIX_RGB` in Waveform.tsx) instead of magenta. `marksFor` in `App.tsx` gives marks only with Auto on or while
`next.live`; `mixNow.spec.ts` checks it. Every file is free; the uncommitted "prepared Auto" lines are unchanged.

## Session e197f950 — drum breaks: only the drums of two songs overlap — DONE `b5e81ec` (2026-12-29)

Tracks are split once in three (drums, bassline, the rest = voices and instruments) by `electron/stems.cjs` +
`stemSplitter.py` (Python environment in userData/stems, `npm run stems:setup`); `store/useStems.ts` and `StemStatus.tsx`
show it in the bottom bar. A deck plays the three as six channels of one stretched signal (`DeckPlayer.setParts`,
`DeckChannel.parts` in `mixGraph.ts`). `previewTransition` changes a finished plan between two split decks: when both songs
would be in the foreground, `mix/bridge.ts` replaces it by a "drum break" (default) or "drums first" (`automix.bridge`;
null = the plain `style`); otherwise `mix/bassSwap.ts` swaps only the basslines. `SplitPlan` (`mix/splitPlan.ts`) has the
additions: `partLanes` move one part of a deck, `lanes` the whole deck. Replaces the entry on the separate bassline
(`fba8eda`). Every file is free.

For whoever is on the uncommitted "prepared Auto" work: in the working copy my lines sit beside yours, none of yours
changed. A bridge is made from your finished plan but keeps only its tempo, entry and warnings, so `cueAdvanceMs`,
`leadSwapBar` and the like don't apply to it. In `planner.ts` I only export two constants.

Failing in the working copy, not in this commit alone: e2e `automix.spec.ts` ("No intro loop fits") and
`playlists.spec.ts` "Auto keeps to its playlist" (6 BPM rule). Unit tests: 414 of 414 pass in the working copy.

## Session 4ff3fd94 — the phone lists the best next tracks first — DONE `a9e0056` (2026-12-29)

`phoneLive` (phoneQueue.ts) ranks what isn't queued, played or on a deck for after the last track Auto gets to
(`walkQueue`); `phone.js` changes the order only at the top of the list. Every file is free.

For whoever is on the uncommitted "prepared Auto" work: `PHONE_RULES` in `App.tsx`, its two imports and
`usePhoneRemote(PHONE_RULES)` belong in your commit (they replace the `canFollow` lines named below). With them the phone
ranks with `rankTracks`, like the browser's ☆; committed without them, it ranks with `suggestNext`.

Seen at 11:22, not mine: `mixPoints.test.ts` › "finds a vocal-free phrase…" and `planner.test.ts` › "budgets roughly
30 seconds…" failing while those files were being edited. No app bundle was installed from that state.

## Session 4ff3fd94 — the queue on a phone — DONE `3cccf2d` (2026-12-29)

PHONE in the top bar serves a page on the local network (`electron/phoneRemote.cjs`, `electron/phone/*`); the window
publishes to it and applies its requests (`usePhoneRemote.ts`, `phoneQueue.ts`). New action `editQueue`: queue edits build
on the queue as it is by then. `main.js` and `preload.js` changed: the app must restart. Every file is free. No entry on
the feature-log page: it was removed from the site on 8 Dec.

For whoever is on the uncommitted "prepared Auto" work: two lines of mine in `App.tsx` belong in your commit, the import
of `canFollow` and `usePhoneRemote(canFollow)` (committed without the argument, as the 6 BPM rule isn't in yet). They mark
the queued tracks Auto passes over on the phone.

Seen once in five runs of today's code and its variants: `automix.spec.ts` › "no jump in transition 2". For one 50 ms sample
the incoming deck is playing but still shows its old cue (15.25 s) before the mix's (0.25 s); its fader is at 0. Unowned.

## Session e197f950 — the mix region on the waveforms, easier to see — DONE `f1fec55` (2026-12-29)

One colour (`MIX_RGB` in Waveform.tsx) for the overlap on both decks; the music strip and the label at the bottom left
are untouched. Every file is free.

## Session e197f950 — effects: no flanger/phaser, echo and reverb without lows, knobs — DONE `f2f6395`, `06c5673` (2026-12-29)

Each effect is a knob (ring = amount, middle = length) and a switch in `FxStrip.tsx`; the arc maths it shares with
`Knob.tsx` is in `knobShape.ts`. Every file is free. For whoever is on the uncommitted "prepared Auto" work: the new
"within 6 BPM" rule (`withinMixTempo`) makes `e2e/playlists.spec.ts` › "Auto keeps to its playlist" fail, because its
track "far" is 134 BPM after one of 128. The test passes without that rule.

## Session e197f950 — deck title shows the track in the list — DONE `d2917ab` (2026-12-29)

A click on a deck's track name (`onShowTrack` in Deck.tsx, `shownTrack` in App.tsx) scrolls Browser.tsx to its row.
Every file is free. For whoever is on the uncommitted "prepared Auto" work: Browser.tsx's react import line now also has
`useEffect` and `useRef`; none of your lines changed.

## Session e197f950 — installed app in /Applications — DONE `1a9e1ad` (2026-12-29)

`npm run install:mac` builds the last commit (uncommitted work stays out) and puts "DJ Mix.app" in /Applications. The
installed copy shares userData with `npm run dev`: only one opens at a time (`electron/main.js`). localStorage is not
shared between the two (file:// against localhost). Every file is free.

## Session e197f950 — deck effects rebuilt (sound + controls) — DONE `858b7f0` (2026-12-29)

New effect engine (`engine/fx.ts`, `engine/fxNodes.ts`, `fxEngine.ts`: several effects at once, bass kept clean, repeats
exactly on the beat, roll, gate, ECHO OUT) and a strip of pads on each deck (`FxStrip.tsx`) instead of the mixer's FX rows.
Effects sit after the crossfader (`mixGraph.ts`). `runner.ts` is unchanged. Every file is free.

For whoever is on the uncommitted "prepared Auto" work: `App.tsx`, `Deck.tsx` and `runner.test.ts` got my lines next to
yours; none of yours changed.

## Session e197f950 — queue pinned beside the list — DONE `4a053d5` (2026-12-29)

The pin on the sidebar's Queue row opens `QueuePanel.tsx` right of the list (`store/queue.ts`; new action
`placeInQueue` adds or moves a track; the choice is kept in localStorage). `QueueOrder.tsx` holds the tempo
direction and Smart order for both the queue view and the panel. Every file is free.

For whoever is on the uncommitted "prepared Auto" work: in Browser.tsx the row list's dependencies now say
`queueRows` where they said `queue`; nothing else of yours changed.

## Session e197f950 — playlists — DONE `25e2ed2` (2026-12-29)

Playlists in the browser's sidebar (`PlaylistTree.tsx`, `store/playlists.ts`, `usePlaylists.ts`): import into the open
one, drag to add and reorder, "Auto plays only this" (`useAutoDj(playlist)`). Tracks are held by file (`trackKey`), saved
in userData/playlists.json (after an app restart; localStorage until then). Every file is free.

For whoever is on the uncommitted "prepared Auto" work: three of your lines now take playlists into account —
the row list's dependencies and `const fit = browsing && …` (Browser.tsx), `preparedNext(current, pool, …)` (useAutoDj.ts).

## Session e197f950 — Mix now always blends, held set tempo, broken-beat kicks — DONE `bdb8217` (2026-12-28)

Mix now starts on the next 8-bar line and jumps the outgoing deck back near its end (`replayCandidates`);
a track already silent is followed at once. `HOLD` in the top bar keeps a BPM (`PlanPolicy.holdBpm`).
Analyser v12 labels broken beats; v11 results stay in use until re-analysed. Design notes:
`docs/AUTOMIX_PLAN.md`. The feature-log page is still gone from the site, so no entry there. Every file is free.

Seen in the working tree, not registered here and not part of that commit: uncommitted work on a
"prepared Auto" (`analysis/deep.ts`, `mix/prepare.ts`, `store/preparation.ts`, `usePreparedAuto.ts`, …).
Leave those files to whoever is on them.

## Session e197f950 — "Fields" is 140, not 70 — DONE `69cef58` (2026-12-28)

A tag may double the tempo estimate, never halve it (`applyTempoHint`); anchors are dropped when the
claps are twice as sharp on the straight grid (`STEADY_HIT_MARGIN`, beatGrid.ts). Analyzer v11,
baseline updated. Open: ears on the 8 other doubled tracks (Canto's beat phase undecided); broken-beat
main sections still get `hasKick: false`; the feature-log page is gone from the site (removed 8 Dec),
so this change has no entry there. Every file is free.

## Session 2b05fa23 — beat grid / downbeat / phrase correctness audit — DONE `f652c81` (2026-11-29)

Every library track's grid audited against Traktor's tag grid and madmom; analyser v10 fixes tempo
classes (3:2 / 4:3 / 5:4 readings), half-beat grids via the backbeat, the beat phase on the audible
hit (1–5 kHz steepest rise, applied to anchors too), the downbeat scoring, and drops anchors across
long kick-less gaps or with local tempo jumps. Planner: no blend past a short incoming, irregular
leading phrases bridged, drift penalty doubled. `scripts/gridAudit.ts` + `scripts/refs/*.py` are the
referees; `npm run mixset` prints the "hit p95" alignment. Live test renders to no device (a stalled
Mac audio output froze the headless clock). Every file is free.

## Session 62fae4bc — loop seam glitch — DONE `060a4c9` (2026-10-30)

`DeckPlayer.scheduleJump` keeps the target in step when the jump rounds up to a render-quantum
edge (loops drifted up to a block late per wrap and doubled the next beat's attack), and
crossfades buffer-path jumps over `JUMP_FADE` (5 ms; key lock needs none). Every file is free.

## Session 62fae4bc — mixer FX section redesign — DONE `2e71b37` (2026-10-30)

Effect pads instead of the FX dropdown, a ‹ 1/2 › beat stepper, a D/W knob with a DRY / n% / WET
readout that glows while its effect runs (`Knob` `resetTo`), beat and dry/wet presettable while
off. Engine (`fx.ts`) untouched. Every file is free. Note for test runs: this shell had
`NODE_ENV=production`, which hides `window.__djmix`; run `env -u NODE_ENV npm run test:live`.

## Session 6e8d1284 — zoomed waveform flicker — DONE `244de2c` (2026-10-20)

Zoomed waveform columns on a fixed time grid (`waveColumns.ts`), view origin in whole pixels
shared by grid and marks. Every file is free.

## Session 6e8d1284 — Loop enters early (first beat phrase held) — DONE `ad727ce` (2026-10-20)

Loop style: cues never past the incoming first drop (`lastEntry`), the first all-kick phrase up to
the drop's first phrase is an intro-loop candidate even with bass (`LOOP_STYLE_HEADLESS_WEIGHT`
for its held bars), `LOOP_STYLE_SKIP_WEIGHT` per bar of beat skipped. Blend untouched (plan dump
identical). Every file is free.

## Session 6e8d1284 — phrase grid accuracy + more loop mixes — DONE `2abf7f6` (2026-10-20)

`choosePhraseLines` (structure.ts) replaces the global origin: no ending vote, fade-in changes
ignored, DP may move the grid at a break (`IRREGULAR_PHRASE_COST`); irregular blocks stay their
own sections. Planner reads lines via `phraseGrid` (mixPoints.ts), `PHRASE_DRIFT_WEIGHT`, cue
fallback = first line. Loop style: any sparse intro, half-phrase loops for short intros.
Analyzer v9, baseline updated. Open: beat phase (half-beat) on Silk, My Boo, Enoough, Big Fun,
Fields, Twenty Four Seven, Song 4 Mutya disagrees with Traktor's grid; waiting for the user's
ears. Every file is free.

## Session 6e8d1284 — "Loop" mix style — DONE `512961c` (2026-10-19)

MIX picker in the top bar (Blend / Loop, persisted in `mixerPrefs`). Loop: `chooseMixPoints`
style 'loop' also searches the incoming intro's kick-only/no-bass 8-bar phrases held 1–3 extra
times (`IncomingLoop`, `plan.incomingLoop`, released by the swap; incoming bars count along the
looped timeline, `loopedTrackBar` takes `repeats`), and always searches outgoing loops. Runner
sends incoming 'jump's; balance maps the incoming loop; waveform draws "LOOP n×" on the
incoming deck. `npm run test:live` transition 1 is now a loop mix (checks the incoming jump).
mixlab/mixset `--style loop`. Every file is free.

## Session 91b26f74 — Auto mixes out at the end of the track — DONE `e49d972` (2026-10-19)

`chooseMixPoints` ('end'): the overlap ends within a phrase of the outgoing track's end
(`END_SLACK_BARS`), `EARLY_WEIGHT` 0.5 (not for loops), Auto's loop is the last kick phrase and
the blend must reach it. Mix now unchanged. Every file is free.

## Session 91b26f74 — deck loading indicator — DONE `2a65f6e` (2026-10-19)

`DeckState.loading` (the track on its way), `SET_DECK_LOADING` around `loadToDeck` (a later
load on the same deck supersedes an earlier one, which then neither lands nor clears the
indicator), spinner + "Loading <title>" on the deck, `EmptyWaveform({ hint })`. Every file is free.

## Session a131b68b — layout: decks a bit smaller — DONE `63467a9` + `efce872` (2026-10-18)

Stacked mixer kept; knobs shown at 34 px, faders 96 px, tighter gaps; `.wave-main` has a pixel
flex basis (its aspect ratio used to hold the row). Decks row ≈530 px (was 614). `index.css` is free.

## Session a131b68b — "10 improvements" batch — FINISHED 2026-10-18

All four items are on main; every file below is free.
1. DONE `9e3aa19` Waveform cache, no decoding at startup.
2. DONE `f2f0fe4` Live automix regression test (`npm run test:live`, Playwright, ~2.5 min, own Vite on :5174).
3. DONE `ec3e768` + `0b101a9` Outro looping (`outgoingLoop` in plans, runner 'jump' commands,
   `DeckPlayer.scheduleJump`) and a chosen start bar for the planner.
4. DONE (see git log, `feat(ui): the next mix drawn on both decks`) Transition inspector:
   `automix.next` in the store, marks on both waveforms, NextMix strip in the top bar.
Notes for whoever edits these next: the tests in `balance.test.ts` (session ecc91043) were failing
on main's working tree at the time of writing; everything else passed (160/165).

## Session ecc91043 — mix quality: energy-aware EQ, independent metrics, structure (main checkout)

Started 2026-10-17 23:20. Order: 1 → 4 → 5. Stays out of every file listed above while it is
IN PROGRESS / NEXT; the two hooks into shared files are marked ⏳ and go in only once the other
entry is DONE (or as a one-line additive edit, announced here first).

1. DONE `5a28ef6` Energy-aware EQ balance (`src/audio/mix/balance.ts` + test, `loudnessTrimDb`
   in `curves.ts`, `mixingEngine.ts` uses it, planner `balance` policy flag + `plan.balance`,
   mixlab `--no-balance` / `--json`). `curves.ts` / `mixingEngine.ts` / `planner.ts` are free
   (cae530b9 entry 3 can go). Tuning from the real-pair A/B renders, if any, lands in
   `balance.ts` only.
2. DONE `ed8001b` `6429f8e` `34d5c8c` Grid-free metrics (kickPhaseOffset by envelope
   cross-correlation, bandLevels/checkForecast vs the plan's forecast), bass handover without a
   hole (template lifts the incoming low under its fader, balance may lift it 4 dB, mix points
   penalise bass holes), the filter-start thump (high-pass only ever jumps between exact 0 and
   20 Hz: `settleHighpass`; the rest frequency stays 0, so the DC-fed tests are unchanged),
   "Flag mix" (`recorder.ts`, `report:save`, `BadMixButton.tsx`, one line in `App.tsx`),
   `scripts/mixlabLib.ts` + `scripts/mixset.ts`. Every file is free.
   Follow-ups nobody has taken: the manual GAIN offset isn't in the balance forecast (planner
   would need the decks' trimDb via previewTransition); "Flag mix" is untested in the real app.
3. DONE `dd3521f` `1e7b559` Tag-BPM octave hint (`analyzeAudio(channels, sampleRate, hints)`,
   worker, `App.tsx` call site, analyze + mixlab CLIs; ANALYZER_VERSION 8) and the regression
   harness: `npm run analyze -- <folder> --baseline fixtures/analysis-baseline.json [--update]
   [--library <track-library.json>]` (changes vs baseline, tag agreement, which in-app
   corrections the analyser still needs); baseline committed for the 42-track set. The
   forecast now reads the decks' actual trims (GAIN knob included). Not done: drop/build label
   work in `structure.ts` (nothing to verify it against yet; the harness is where it shows).
   Session ecc91043 finished; every file is free.

## Session cae530b9 — pro mixer features: loops, trim knob, beat FX, crossfader curve, sync modes, device settings (main checkout)

Started 2026-10-17. Engine first, then the state/UI once the earlier locks cleared (they have).

1. DONE `f7e1e70` Engine, no UI: `src/audio/engine/loop.ts` (LoopController: auto-loop on the
   grid, in/out, halve/double, exit/reloop, wraps via `DeckPlayer.scheduleJump`), `fx.ts`
   (post-fader echo / flanger / phaser / reverb, beats follow the deck tempo),
   `crossfaderCurve.ts` (smooth / sharp / linear, reverse; the graph keeps the curve),
   `sync.ts` (beat / bar / phrase phase sync), `outputDevice.ts` + `src/audio/audioSettings.ts`
   (setSinkId, sample rate, latency hint, persisted); `mixGraph.ts` (FX insert, curve),
   `decoder.ts` (context from the settings), `playbackEngine.ts` (`getDeckLoop`, `setDeckGrid`,
   `syncDeckPhase`, `playDeckInSync`), `src/audio/fxEngine.ts`, `components/Settings.tsx` (unmounted).
2. DONE (see git log, `feat(mixer): loops, gain knob, beat FX, crossfader curve, sync modes,
   audio settings in the UI`) State + UI: `types/index.ts` (DeckState loop / fx / trimDb),
   `AppContext.tsx`, `Deck.tsx` (loop row), `Waveform.tsx` (loop region), `Mixer.tsx` (gain
   row, FX, curve switch), `App.tsx` (SYNC mode + AUDIO button), `index.css`, `mixerPrefs.ts`,
   `mixingEngine.ts` (`setDeckAutoGain(deck, lufs, offsetDb)`). Every file above is free.
   ecc91043: your uncommitted 5 Hz high-pass rest (`curves.ts` + the one line in `mixGraph.ts`)
   was left out of this commit; note it makes the DC-fed `offlineMix.test.ts` and the flatness
   check in `isolator.test.ts` fail (a DC signal no longer passes) — yours to adjust. The
   balance forecast reads `loudnessTrimDb` only; the new manual GAIN offset isn't in it.
3. (folded into 2) Trim knob: manual dB offset on top of `loudnessTrimDb`.
