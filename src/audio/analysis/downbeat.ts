import type { BeatClock } from './beatClock';
import { audibleAt, changeColumns, changeGains } from './change';
import { powerToDb } from './dsp';
import { frameAt, type SpectralFeatures } from './spectrum';

/*
 * Cues for which beat of each four is the downbeat, each read per candidate phase:
 * - the arrangement changes on bar lines: harmonic (chroma) and level (three bands) change
 *   with a 4-beat context on each side, counted squared where it rises (a few real section
 *   changes outweigh many small in-bar ones), and with a 2-beat context counted plainly
 *   together with the backbeat; both scaled to their strongest phase, one vote each;
 * - the backbeat: claps and snares on beats 2 and 4 settle the parity, but only as far as the
 *   pattern is clean (both of them there, neither of beats 1 and 3). A clap layered on the kick
 *   on 1 and 3, or percussion on every beat, says nothing about the parity;
 * - the accent: the kick on the one is stronger than on the other beats. The cue that decides
 *   when the backbeat is unclean (a stomp on 1 and 3, a broken beat).
 * Both of the last two are in z units of the track's own onsets, so a clean backbeat or a
 * clear accent outweighs the arrangement cues, and a faint one doesn't.
 *
 * And a witness for close calls: most files begin on the one, so a first sound right on a beat
 * tips a near tie. Together with the arrangement's big changes it overrules the rest: when
 * those fall on the beats counted from the first sound, claps that say otherwise are a half-time
 * snare or a fill (a file that begins with a pickup has its changes on the other cues' ones).
 */
/** Beats compared on each side of a candidate bar line: a bar, and a half bar. */
const LONG_CONTEXT_BEATS = 4;
const SHORT_CONTEXT_BEATS = 2;
/** Vote weights of the backbeat clarity and the kick accent (z units). */
const BACKBEAT_WEIGHT = 1;
const ACCENT_WEIGHT = 0.5;
/** Vote of the first sound, when it sits on a beat (give or take this much of one). */
const FIRST_SOUND_WEIGHT = 0.4;
const ON_BEAT = 0.2;
/** Share of all change the first sound's ones must hold over the other cues' to overrule them. */
const OVERRULE_SHARE = 0.2;
/** The big changes: this many beats compared on each side, enough of them heard. */
const CHANGE_SCALES = [8, 16];
const CHANGE_CONTEXT_BEATS = 8;
const HEARD_BEATS = 16;
const HEARD_SHARE = 0.9;
const PHASES = [0, 1, 2, 3];

/**
 * Picks which beat of each group of four is the downbeat (phase = beat index mod 4), with a
 * confidence from the margin over the runner-up (0 when two phases tie). `firstSound` is where the
 * file's music begins, in seconds.
 */
export function findDownbeatPhase(
  spectral: SpectralFeatures,
  clock: BeatClock,
  duration: number,
  firstSound?: number,
): { phase: number; confidence: number } {
  const firstBeat = Math.ceil(clock.beatAt(0) - 1e-9);
  const beats = Math.floor(clock.beatAt(duration)) - firstBeat;
  if (beats < 16) return { phase: 0, confidence: 0 };

  const chroma: Float64Array[] = [];
  const bands = [new Float64Array(beats), new Float64Array(beats), new Float64Array(beats)];
  const clap = new Float64Array(beats);
  const kick = new Float64Array(beats);
  // Strongest low and mid onset anywhere in the beat.
  const lowHit = new Array<number>(beats).fill(0);
  const midHit = new Array<number>(beats).fill(0);

  for (let i = 0; i < beats; i++) {
    const start = frameAt(spectral, clock.timeOf(firstBeat + i));
    const end = Math.max(start + 1, frameAt(spectral, clock.timeOf(firstBeat + i + 1)));
    const vector = new Float64Array(12);
    const power = [0, 0, 0];
    let count = 0;
    for (let f = start; f < end && f < spectral.frames; f++) {
      for (let pc = 0; pc < 12; pc++) vector[pc] += spectral.chroma[f * 12 + pc];
      power[0] += spectral.lowPower[f];
      power[1] += spectral.midPower[f];
      power[2] += spectral.highPower[f];
      lowHit[i] = Math.max(lowHit[i], spectral.fluxLow[f]);
      midHit[i] = Math.max(midHit[i], spectral.fluxMid[f]);
      count++;
    }
    chroma.push(vector);
    power.forEach((p, band) => (bands[band][i] = Math.log10(p / Math.max(1, count) + 1e-12)));

    let clapPeak = 0;
    let kickPeak = 0;
    for (let f = Math.max(0, start - 1); f <= start + 1 && f < spectral.frames; f++) {
      clapPeak = Math.max(clapPeak, spectral.fluxMid[f]);
      kickPeak = Math.max(kickPeak, spectral.fluxLow[f]);
    }
    clap[i] = clapPeak;
    kick[i] = kickPeak;
  }

  const position = (i: number, phase: number) => (((firstBeat + i - phase) % 4) + 4) % 4;
  /** z-scored change (harmonic plus level) at each beat over `context` beats on each side. */
  const changeAt = (context: number) => {
    const harmonic = new Float64Array(beats);
    const level = new Float64Array(beats);
    for (let i = context; i + context <= beats; i++) {
      harmonic[i] = 1 - cosine(sumVectors(chroma, i - context, i), sumVectors(chroma, i, i + context));
      for (const band of bands) level[i] += Math.abs(mean(band, i, i + context) - mean(band, i - context, i));
    }
    return add(zScore(harmonic, context, beats - context), zScore(level, context, beats - context));
  };
  /** Mean of `value(i)` over the bar lines of a phrase (beats `context` clear of the ends). */
  const overBarLines = (phase: number, context: number, value: (i: number) => number) => {
    let sum = 0;
    let count = 0;
    for (let i = context; i + context <= beats; i++) {
      if (position(i, phase) !== 0) continue;
      sum += value(i);
      count++;
    }
    return sum / Math.max(1, count);
  };

  const longChange = changeAt(LONG_CONTEXT_BEATS);
  const shortChange = changeAt(SHORT_CONTEXT_BEATS);
  const backbeatZ = zScore(clap, 0, beats);
  const kickZ = zScore(kick, 0, beats);

  const backbeat = PHASES.map((phase) => {
    let sum = 0;
    for (let i = 0; i < beats; i++) sum += position(i, phase) % 2 === 1 ? backbeatZ[i] : -backbeatZ[i];
    return sum / beats;
  });
  const sectionChange = PHASES.map((phase) => overBarLines(phase, LONG_CONTEXT_BEATS, (i) => Math.max(0, longChange[i]) ** 2));
  const barChange = PHASES.map((phase, p) => overBarLines(phase, SHORT_CONTEXT_BEATS, (i) => shortChange[i]) + backbeat[p]);

  // Mean clap and kick strength at each of the four beat positions (of phase 0).
  const profile = (values: Float64Array) => {
    const sums = [0, 0, 0, 0];
    const counts = [0, 0, 0, 0];
    for (let i = 0; i < beats; i++) {
      const p = position(i, 0);
      sums[p] += values[i];
      counts[p]++;
    }
    return sums.map((v, p) => v / Math.max(1, counts[p]));
  };
  const claps = profile(backbeatZ);
  const kicks = profile(kickZ);
  // How cleanly the claps sit on two positions a half bar apart and off the other two.
  const clarity = (parity: number) =>
    Math.max(0, Math.min(claps[parity], claps[parity + 2]) - Math.max(claps[(parity + 1) % 4], claps[(parity + 3) % 4]));
  const backbeatParity = clarity(1) - clarity(0);
  // Phase p puts beats 2 and 4 on positions p + 1 and p + 3.
  const backbeatVote = PHASES.map((p) => ((p + 1) % 2 === 1 ? backbeatParity : -backbeatParity));
  const accent = PHASES.map((p) => kicks[p] - (kicks[(p + 1) % 4] + kicks[(p + 2) % 4] + kicks[(p + 3) % 4]) / 3);

  const scores = PHASES.map(
    (p) => scaled(sectionChange)[p] + scaled(barChange)[p] + BACKBEAT_WEIGHT * backbeatVote[p] + ACCENT_WEIGHT * accent[p],
  );
  const begins = firstSound === undefined ? undefined : phaseOf(clock.beatAt(firstSound));
  if (begins !== undefined) {
    scores[begins] += FIRST_SOUND_WEIGHT;
    const heard = PHASES.reduce((a, b) => (scores[b] > scores[a] ? b : a));
    if (heard !== begins) {
      const changes = bigChanges();
      const lead = changes[begins] - changes[heard];
      if (lead >= OVERRULE_SHARE) return { phase: begins, confidence: Math.min(1, lead) };
    }
  }
  const order = [...PHASES].sort((a, b) => scores[b] - scores[a]);
  const best = scores[order[0]];
  const second = scores[order[1]];
  return {
    phase: order[0],
    confidence: Math.max(0, Math.min(1, (best - second) / (Math.abs(best) + Math.abs(second) + 1e-9))),
  };

  /** Share of the track's big changes on the ones of each phase. */
  function bigChanges(): number[] {
    const levels = bands.map((band) => Array.from(band, (v) => 10 * v));
    const audible = audibleAt(levels[0].map((_, i) => powerToDb(levels.reduce((sum, db) => sum + 10 ** (db[i] / 10), 0))));
    const meanOf = (column: number[], from: number) => (column[from] + column[from + 1]) / 2;
    const gains = changeGains(changeColumns(levels, [lowHit.map(Math.sqrt), midHit.map(Math.sqrt)]), {
      scales: CHANGE_SCALES,
      context: CHANGE_CONTEXT_BEATS,
      // Two beats against the two before: kick and clap alternate from beat to beat.
      atOnce: (column, beat) => meanOf(column, beat) - meanOf(column, beat - 2),
      reach: 2,
      counts: (beat) => {
        const around = audible.slice(Math.max(0, beat - HEARD_BEATS), beat + HEARD_BEATS);
        return beat <= beats - HEARD_BEATS && around.filter(Boolean).length >= HEARD_SHARE * around.length;
      },
    });
    const total = gains.reduce((sum, gain) => sum + gain, 0) || 1;
    return PHASES.map((phase) => gains.reduce((sum, gain, i) => (position(i, phase) === 0 ? sum + gain : sum), 0) / total);
  }
}

/** The phase whose ones include the beat at `beat`; undefined between beats. */
function phaseOf(beat: number): number | undefined {
  const nearest = Math.round(beat);
  return Math.abs(beat - nearest) <= ON_BEAT ? ((nearest % 4) + 4) % 4 : undefined;
}

/** The cue divided by its largest magnitude over the phases, so each cue votes in [-1, 1]. */
function scaled(cue: number[]): number[] {
  const largest = cue.reduce((m, v) => Math.max(m, Math.abs(v)), 0) || 1;
  return cue.map((v) => v / largest);
}

function sumVectors(vectors: Float64Array[], from: number, to: number): Float64Array {
  const sum = new Float64Array(12);
  for (let k = from; k < to; k++) for (let pc = 0; pc < 12; pc++) sum[pc] += vectors[k][pc];
  return sum;
}

function cosine(a: Float64Array, b: Float64Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 1;
}

function mean(x: Float64Array, from: number, to: number): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += x[i];
  return sum / Math.max(1, to - from);
}

/** z-score over [from, to); values outside the range become 0. */
function zScore(x: Float64Array, from: number, to: number): Float64Array {
  const m = mean(x, from, to);
  let variance = 0;
  for (let i = from; i < to; i++) variance += (x[i] - m) ** 2;
  const sd = Math.sqrt(variance / Math.max(1, to - from)) || 1;
  const out = new Float64Array(x.length);
  for (let i = from; i < to; i++) out[i] = (x[i] - m) / sd;
  return out;
}

function add(a: Float64Array, b: Float64Array): Float64Array {
  return a.map((v, i) => v + b[i]);
}
