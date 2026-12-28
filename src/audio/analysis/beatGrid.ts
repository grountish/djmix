import { anchoredClock, type BeatClock, constantClock } from './beatClock';
import { BUTTERWORTH4_Q, filtfilt, highpass, lowpass, median, parabolicOffset } from './dsp';
import type { SpectralFeatures } from './spectrum';
import { rectifiedDetrend } from './tempo';
import type { GridAnchor } from './types';

export interface BeatGridFit {
  bpm: number;
  /** Seconds per beat. */
  period: number;
  /** Time of one beat in [0, period); beat k sits at beatTime + k · period. */
  beatTime: number;
  isConstant: boolean;
  residualMs: number;
  /** Share of the track where kicks lock clearly onto the grid. */
  coverage: number;
  anchors?: GridAnchor[];
}

/** Fine period search: ±2% around the estimate, coarse then fine steps (in BPM). */
const PERIOD_SEARCH = 0.02;
const COARSE_STEP_BPM = 0.02;
const FINE_STEP_BPM = 0.001;
const FOLD_BINS = 48;

const KICK_CUTOFF_HZ = 150;
/** Centre of the quadrature pair used to remove envelope ripple from low-band tones. */
const KICK_ENVELOPE_HZ = 80;
/** Kick envelope resolution, samples per second (0.5 ms). */
const KICK_ENVELOPE_RATE = 2000;
const KICK_ENVELOPE_SMOOTHING = 0.004;

/** Beats averaged per measurement window, and the hop between windows. */
const WINDOW_BEATS = 16;
const WINDOW_HOP_BEATS = 8;
/** Correlation with the track's average kick a window needs to count as a measurement. */
const MIN_WINDOW_CORRELATION = 0.6;
/** Peak-to-floor ratio of a window's averaged envelope: rejects windows without kicks. */
const MIN_WINDOW_PUNCH = 1.5;
/** Search range once the grid is close. */
const REFINE_SEARCH = 0.03;
/** Windows (s after a beat) over which low-band punch is read: the hit, and its tail. */
const PUNCH_EARLY: [number, number] = [0.005, 0.045];
const PUNCH_LATE: [number, number] = [0.12, 0.2];
/** The half-beat must carry at least this share of the beat's low-band level to be considered… */
const HALF_BEAT_MIN_LEVEL = 0.8;
/** …and decay this many dB more than the beat does. */
const HALF_BEAT_MIN_PUNCH_DB = 3;
/**
 * Backbeat fold: the clap/snare onsets (1–5 kHz) wrapped around two beats. Claps sit on beats 2
 * and 4, so a real backbeat makes one peak; off-beat chords or hats on every eighth make two
 * equal ones. The lone peak must be this sharp (relative to a flat fold) and this dominant over
 * the next peak at least ~half a beat away; within the tolerance of the half-beat it moves the
 * grid there, within it of the beat it keeps the grid, else it says nothing.
 */
const BACKBEAT_FOLD_BINS = 48;
const MIN_BACKBEAT_SHARPNESS = 3.5;
const MIN_BACKBEAT_DOMINANCE = 2;
const BACKBEAT_PHASE_TOLERANCE = 0.15;
/** The second peak is looked for at least this many beats from the first. */
const BACKBEAT_PEAK_DISTANCE = 0.58;
const MIN_OUTLIER_LIMIT = 0.004;
/**
 * The beat is where the hit is heard. The low-band rise that fits the grid lags a soft kick's
 * click by tens of milliseconds and, on a track whose low end is a bassline rather than a kick,
 * sits on the bass. So the final phase is the attack of the 1–5 kHz band (the kick's click, the
 * clap, the snare) averaged over the beats, looked for within a quarter beat (at most 80 ms) of
 * the low-band grid; without a clear attack there (a pure sub kick) the low-band phase stands.
 */
const TRANSIENT_BAND_HZ: [number, number] = [1000, 5000];
/**
 * How far (s) from the low-band grid the hit is looked for, never more than a quarter beat: a
 * soft kick's click leads its low-band rise by up to ~60 ms, and on a track whose low end is a
 * bassline the audible hit sits that far off too.
 */
const TRANSIENT_REACH_BEATS = 0.25;
const TRANSIENT_REACH_S = 0.08;
/** The rise is read over this long (s), and must climb this share of the window's range to count. */
const TRANSIENT_RISE_S = 0.005;
const MIN_TRANSIENT_RISE = 0.1;
const CONSTANT_TEMPO_MAX_RESIDUAL_MS = 3;
/**
 * Anchors, measured on the low band, are dropped when the audible hit, averaged over the beats,
 * attacks this many times more steeply on the straight grid than on the anchored one: sections
 * with different low ends (a bass stab for the kick) look like shifts there, while the claps run
 * straight through. Twice is deliberate: several library tracks sit at 1.2–1.8.
 */
const STEADY_HIT_MARGIN = 2;
/**
 * Kicks this far off the straight grid in consecutive windows are a real local shift (an edit,
 * a re-recorded section), not noise: the robust fit would drop them as outliers, so they are
 * checked separately and turn the grid into measured anchors.
 */
const LOCAL_SHIFT_MS = 4;
const LOCAL_SHIFT_WINDOWS = 2;
/**
 * Kicks this far off a clock score nothing in its alignment check; nearer ones score in
 * proportion. Anchors replace the straight grid only when they align the kicks better.
 */
const ALIGNMENT_TOLERANCE = 0.01;
const ALIGNMENT_MARGIN = 0.05;
/** Shift measurements are median-filtered over this many windows: a lone spike is noise. */
const SHIFT_MEDIAN_WINDOWS = 5;
/**
 * Longest stretch (beats) between measured anchors the tracker may bridge. Across a longer
 * kick-less gap (a track whose kick only plays at its start and end) the beat count on the far
 * side is extrapolated and can be off by a beat, while the straight grid through both ends holds.
 */
const MAX_ANCHOR_GAP_BEATS = 128;
/**
 * Largest jump in local tempo, from one anchor interval to the next, an anchored clock may
 * imply. Real drift moves by a fraction of a percent per bar and an edit shifts the grid by tens
 * of milliseconds at most; more means an anchor sat on the wrong hit (the straight grid through
 * the track fits the beats better then), and the transition runner would refuse to lock on it.
 */
const MAX_ANCHOR_TEMPO_JUMP = 0.025;

interface WindowMeasurement {
  /** Centre beat index. */
  beat: number;
  /** Lag of this window's kicks against the track's average kick, seconds. */
  offset: number;
  weight: number;
}

interface KickEnvelope {
  values: Float32Array;
  /** Value j describes time (j + 0.5) / rate. */
  rate: number;
}

/**
 * Fits a beat grid precise to well under a millisecond: the tempo estimate is refined by
 * folding onsets over the whole track, kick lags measured over 4-bar windows are regressed
 * against beat index to correct the period, and the track's average kick sets the phase.
 */
export function fitBeatGrid(
  mono: Float32Array,
  sampleRate: number,
  spectral: SpectralFeatures,
  bpmEstimate: number,
): BeatGridFit {
  const duration = mono.length / sampleRate;
  const frameRate = spectral.sampleRate / spectral.hop;
  const foldOnset = combineOnsets(spectral.fluxLow, spectral.flux);

  let { bpm, phase } = searchPeriod(foldOnset, frameRate, bpmEstimate);
  let period = 60 / bpm;
  let beatTime = phase * period;

  const envelope = kickEnvelope(mono, sampleRate);
  const lastBeat = () => Math.floor((duration - beatTime) / period) - 1;

  let windows: WindowMeasurement[] = [];
  const refine = (): LineFit | null => {
    let fit: LineFit | null = null;
    for (let pass = 0; pass < 4; pass++) {
      const template = averageKick(envelope, gridBeats(beatTime, period, 0, lastBeat()), period);
      const search = pass === 0 ? period / 4 : REFINE_SEARCH;
      windows = measureGridWindows(envelope, template, beatTime, period, lastBeat(), search);
      fit = fitRobustLine(windows);
      if (!fit) break;
      beatTime += fit.intercept - fit.slope * fit.beatMean;
      period += fit.slope;
    }
    return fit;
  };
  let fit = refine();

  // The onset fold can land on an off-beat bassline instead of the kick when both hit as hard.
  // The backbeat settles it where there is one: claps and snares sit on beats 2 and 4, never on
  // the off-beat eighths. Without a clear backbeat, percussiveness decides: a kick decays within
  // a fifth of a second, a held bass note doesn't, so when the half-beat positions are as loud
  // and clearly more percussive the grid moves onto them.
  const backbeat = backbeatPhase(spectral, beatTime, period, lastBeat());
  let flip = backbeat === 'half';
  if (backbeat === undefined) {
    const onBeat = lowBandPunch(envelope, beatTime, period, lastBeat());
    const offBeat = lowBandPunch(envelope, beatTime + period / 2, period, lastBeat());
    flip = offBeat.early >= HALF_BEAT_MIN_LEVEL * onBeat.early && offBeat.decayDb >= onBeat.decayDb + HALF_BEAT_MIN_PUNCH_DB;
  }
  if (flip) {
    beatTime += period / 2;
    fit = refine();
  }

  beatTime += kickOnset(averageKick(envelope, gridBeats(beatTime, period, 0, lastBeat()), period));
  bpm = 60 / period;
  beatTime = ((beatTime % period) + period) % period;

  const accepted = fit?.accepted ?? [];
  const residualMs = fit ? fit.rmsResidual * 1000 : 0;
  const coverage = windows.length ? accepted.length / windows.length : 0;
  const steady = residualMs <= CONSTANT_TEMPO_MAX_RESIDUAL_MS;

  let anchors: GridAnchor[] | undefined;
  if (fit && (!steady || hasLocalShift(windows, fit))) {
    // A steady tempo with local shifts only needs small measured offsets; a drifting one is
    // tracked. Either way the anchors must line the kicks up better than the straight grid,
    // and must not leave a gap the tracker could only guess across.
    const candidate = steady
      ? shiftAnchors(envelope, beatTime, period, lastBeat())
      : trackAnchors(envelope, beatTime, period, lastBeat());
    const widestGap = candidate.reduce((gap, a, i) => (i === 0 ? 0 : Math.max(gap, a.beat - candidate[i - 1].beat)), 0);
    const localPeriods = candidate.slice(1).map((a, i) => (a.time - candidate[i].time) / (a.beat - candidate[i].beat));
    const worstJump = localPeriods.reduce((worst, p, i) => (i === 0 ? 0 : Math.max(worst, Math.abs(p / localPeriods[i - 1] - 1))), 0);
    if (candidate.length >= 2 && widestGap <= MAX_ANCHOR_GAP_BEATS && worstJump <= MAX_ANCHOR_TEMPO_JUMP) {
      const straight = alignmentScore(envelope, constantClock(beatTime, period), period, lastBeat());
      const anchored = alignmentScore(envelope, anchoredClock(candidate, period), period, lastBeat());
      if (anchored > straight + ALIGNMENT_MARGIN) anchors = candidate;
    }
  }

  // Where the hit sits relative to the low-band grid, read on the final beats (the anchored
  // ones on a drifting track); applied to the grid and its anchors alike, since the anchors are
  // measured on the low band and would otherwise undo the move.
  const hits = bandEnvelope(mono, sampleRate, TRANSIENT_BAND_HZ);
  const hitOn = (clock: BeatClock) =>
    steepestRise(
      averageKick(hits, Array.from({ length: lastBeat() + 1 }, (_, k) => clock.timeOf(k)), period),
      Math.min(TRANSIENT_REACH_BEATS * period, TRANSIENT_REACH_S),
    );
  let hit = hitOn(anchors ? anchoredClock(anchors, period) : constantClock(beatTime, period));
  if (anchors) {
    // The low band moved between sections; if the audible hit did not, the straight grid holds.
    const straightHit = hitOn(constantClock(beatTime, period));
    if (straightHit && straightHit.rise >= STEADY_HIT_MARGIN * (hit?.rise ?? 0)) {
      anchors = undefined;
      hit = straightHit;
    }
  }
  const hitOffset = hit?.offset ?? 0;
  beatTime = (((beatTime + hitOffset) % period) + period) % period;
  anchors = anchors?.map((a) => ({ beat: a.beat, time: a.time + hitOffset }));
  return { bpm, period, beatTime, isConstant: !anchors, residualMs, coverage, anchors };
}

/**
 * Anchors for a steady tempo with local shifts: each window's kick attack measured against the
 * straight grid (never more than an eighth of a beat from it), median-filtered so only shifts
 * that last are kept. The attack, not the kick's shape, is what has to line up, and sections
 * often use different kicks. Anchors at the first and last beat carry the nearest measurement,
 * so the clock never extrapolates a noisy end slope.
 */
function shiftAnchors(envelope: KickEnvelope, beatTime: number, period: number, lastBeat: number): GridAnchor[] {
  const template = averageKick(envelope, gridBeats(beatTime, period, 0, lastBeat), period);
  const measured: { beat: number; offset: number }[] = [];
  for (let first = 0; first + ANCHOR_WINDOW_BEATS - 1 <= lastBeat; first += ANCHOR_HOP_BEATS) {
    const predicted = gridBeats(beatTime, period, first, first + ANCHOR_WINDOW_BEATS - 1);
    const attack = windowAttack(envelope, template, predicted, period);
    if (attack !== null) measured.push({ beat: first + (ANCHOR_WINDOW_BEATS - 1) / 2, offset: attack });
  }
  if (measured.length < 2) return [];

  const reach = (SHIFT_MEDIAN_WINDOWS - 1) / 2;
  const offsets = measured.map((_, i) =>
    median(measured.slice(Math.max(0, i - reach), i + reach + 1).map((m) => m.offset)),
  );
  const at = (beat: number, offset: number) => ({ beat, time: beatTime + beat * period + offset });
  return [
    at(0, offsets[0]),
    ...measured.map((m, i) => at(m.beat, offsets[i])),
    at(lastBeat, offsets[offsets.length - 1]),
  ].filter((a, i, all) => i === 0 || a.beat > all[i - 1].beat);
}

/**
 * How well a clock lines up the kicks: per window, 1 when the window's kick attack sits on the
 * clock's beats, falling to 0 at ALIGNMENT_TOLERANCE off (or without a clear kick). Mean over
 * all windows, so stretches where the clock loses count weigh against it.
 */
function alignmentScore(envelope: KickEnvelope, clock: BeatClock, period: number, lastBeat: number): number {
  const beats = Array.from({ length: lastBeat + 1 }, (_, k) => clock.timeOf(k));
  const template = averageKick(envelope, beats, period);
  let total = 0;
  let count = 0;
  for (let first = 0; first + WINDOW_BEATS - 1 <= lastBeat; first += WINDOW_HOP_BEATS) {
    const attack = windowAttack(envelope, template, beats.slice(first, first + WINDOW_BEATS), period);
    if (attack !== null) total += Math.max(0, 1 - Math.abs(attack) / ALIGNMENT_TOLERANCE);
    count++;
  }
  return count ? total / count : 0;
}

/**
 * Kick attack of a window's beats (see kickAttack), or null when the window doesn't hold the
 * track's kick: it must correlate with the average kick, or chord and hat onsets would pass.
 */
function windowAttack(envelope: KickEnvelope, template: Float64Array, beats: number[], period: number): number | null {
  if (measureWindow(envelope, template, beats, REFINE_SEARCH).weight === 0) return null;
  return kickAttack(averageKick(envelope, beats, period));
}

/** Normalised kick flux plus a little broadband flux, for tracks with soft kicks. */
function combineOnsets(kick: Float32Array, broadband: Float32Array): Float32Array {
  const mean = (x: Float32Array) => x.reduce((s, v) => s + v, 0) / x.length || 1;
  const kickMean = mean(kick);
  const broadMean = mean(broadband);
  const out = new Float32Array(kick.length);
  for (let i = 0; i < out.length; i++) out[i] = kick[i] / kickMean + (0.5 * broadband[i]) / broadMean;
  return out;
}

function searchPeriod(
  onset: Float32Array,
  frameRate: number,
  bpmEstimate: number,
): { bpm: number; phase: number } {
  const bins = new Float64Array(FOLD_BINS);
  const scan = (from: number, to: number, step: number) => {
    let best = { bpm: bpmEstimate, phase: 0, score: -Infinity };
    for (let bpm = from; bpm <= to; bpm += step) {
      const fold = foldOnsets(onset, (60 * frameRate) / bpm, bins);
      if (fold.score > best.score) best = { bpm, ...fold };
    }
    return best;
  };

  const coarse = scan(
    bpmEstimate * (1 - PERIOD_SEARCH),
    bpmEstimate * (1 + PERIOD_SEARCH),
    COARSE_STEP_BPM,
  );
  const fine = scan(coarse.bpm - COARSE_STEP_BPM, coarse.bpm + COARSE_STEP_BPM, FINE_STEP_BPM);
  return { bpm: fine.bpm, phase: fine.phase };
}

/** Wraps the onset curve around one beat period; a sharp peak means the period fits. */
function foldOnsets(
  onset: Float32Array,
  periodFrames: number,
  bins: Float64Array,
): { score: number; phase: number } {
  const n = bins.length;
  bins.fill(0);
  let total = 0;
  for (let i = 0; i < onset.length; i++) {
    const value = onset[i];
    if (value === 0) continue;
    const position = ((i / periodFrames) % 1) * n;
    const bin = Math.floor(position);
    const frac = position - bin;
    bins[bin % n] += value * (1 - frac);
    bins[(bin + 1) % n] += value * frac;
    total += value;
  }

  let peak = 0;
  let peakValue = -Infinity;
  const smoothed = (b: number) => bins[(b - 1 + n) % n] + 2 * bins[b] + bins[(b + 1) % n];
  for (let b = 0; b < n; b++) {
    const value = smoothed(b);
    if (value > peakValue) {
      peakValue = value;
      peak = b;
    }
  }
  const offset = parabolicOffset(smoothed((peak - 1 + n) % n), peakValue, smoothed((peak + 1) % n));
  return {
    score: total > 0 ? peakValue / ((4 * total) / n) : 0,
    phase: (((peak + offset) / n) % 1 + 1) % 1,
  };
}

/**
 * Low-band energy envelope. Zero-phase filtering adds no delay, and the quadrature term
 * (x'/ω)² cancels the ripple a low tone leaves in x², so kicks become clean bumps.
 */
function kickEnvelope(mono: Float32Array, sampleRate: number): KickEnvelope {
  const low = filtfilt(
    mono,
    BUTTERWORTH4_Q.map((q) => lowpass(KICK_CUTOFF_HZ, sampleRate, q)),
  );
  const hop = Math.max(1, Math.round(sampleRate / KICK_ENVELOPE_RATE));
  const blocks = Math.floor(low.length / hop);
  const derivativeScale = sampleRate / 2 / (2 * Math.PI * KICK_ENVELOPE_HZ);

  const energy = new Float64Array(blocks);
  for (let j = 0; j < blocks; j++) {
    let sum = 0;
    for (let i = Math.max(1, j * hop); i < Math.min(low.length - 1, (j + 1) * hop); i++) {
      const quadrature = (low[i + 1] - low[i - 1]) * derivativeScale;
      sum += low[i] * low[i] + quadrature * quadrature;
    }
    energy[j] = sum / hop;
  }

  // Centred boxcar: a step's 50% point stays where the step is.
  const radius = Math.max(1, Math.round((KICK_ENVELOPE_SMOOTHING * KICK_ENVELOPE_RATE) / 2));
  const values = new Float32Array(blocks);
  let sum = 0;
  for (let j = 0; j < Math.min(blocks, radius); j++) sum += energy[j];
  for (let j = 0; j < blocks; j++) {
    if (j + radius < blocks) sum += energy[j + radius];
    if (j - radius - 1 >= 0) sum -= energy[j - radius - 1];
    const count = Math.min(blocks - 1, j + radius) - Math.max(0, j - radius) + 1;
    values[j] = sum / count;
  }
  return { values, rate: sampleRate / hop };
}

/**
 * Energy envelope of a band of the signal at the kick envelope's resolution and smoothing
 * (zero-phase filters, so an attack stays where it is).
 */
function bandEnvelope(mono: Float32Array, sampleRate: number, band: [number, number]): KickEnvelope {
  const filtered = filtfilt(mono, [
    ...BUTTERWORTH4_Q.map((q) => highpass(band[0], sampleRate, q)),
    ...BUTTERWORTH4_Q.map((q) => lowpass(band[1], sampleRate, q)),
  ]);
  const hop = Math.max(1, Math.round(sampleRate / KICK_ENVELOPE_RATE));
  const blocks = Math.floor(filtered.length / hop);
  const energy = new Float64Array(blocks);
  for (let j = 0; j < blocks; j++) {
    let sum = 0;
    for (let i = j * hop; i < (j + 1) * hop; i++) sum += filtered[i] * filtered[i];
    energy[j] = sum / hop;
  }
  return { values: smoothEnvelope(energy), rate: sampleRate / hop };
}

/** Centred boxcar over KICK_ENVELOPE_SMOOTHING: a step's 50% point stays where the step is. */
function smoothEnvelope(energy: Float64Array): Float32Array {
  const blocks = energy.length;
  const radius = Math.max(1, Math.round((KICK_ENVELOPE_SMOOTHING * KICK_ENVELOPE_RATE) / 2));
  const values = new Float32Array(blocks);
  let sum = 0;
  for (let j = 0; j < Math.min(blocks, radius); j++) sum += energy[j];
  for (let j = 0; j < blocks; j++) {
    if (j + radius < blocks) sum += energy[j + radius];
    if (j - radius - 1 >= 0) sum -= energy[j - radius - 1];
    const count = Math.min(blocks - 1, j + radius) - Math.max(0, j - radius) + 1;
    values[j] = sum / count;
  }
  return values;
}

function envelopeAt(envelope: KickEnvelope, time: number): number {
  const position = time * envelope.rate - 0.5;
  const i = Math.floor(position);
  if (i < 0 || i + 1 >= envelope.values.length) return 0;
  const frac = position - i;
  return envelope.values[i] * (1 - frac) + envelope.values[i + 1] * frac;
}

/** Adds the envelope around `centre` (±half samples) into `out`. */
function addAround(envelope: KickEnvelope, centre: number, half: number, out: Float64Array): void {
  for (let s = -half; s <= half; s++) out[s + half] += envelopeAt(envelope, centre + s / envelope.rate);
}

/** The track's average kick: envelope averaged over the given beats, ±half a beat. */
function averageKick(envelope: KickEnvelope, beatTimes: number[], period: number): Float64Array {
  const half = Math.round((period / 2) * envelope.rate);
  const values = new Float64Array(2 * half + 1);
  for (const time of beatTimes) addAround(envelope, time, half, values);
  return values.map((v) => v / Math.max(1, beatTimes.length));
}

function gridBeats(beatTime: number, period: number, from: number, to: number): number[] {
  return Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => beatTime + (from + i) * period);
}

/**
 * Where the backbeat sits on a straight grid: 'beat' when the clap/snare onsets fold into one
 * dominant peak on the beats, 'half' when that peak sits on the half-beats, undefined without a
 * clear lone peak (no claps, or percussion on every eighth). See BACKBEAT_FOLD_BINS.
 */
export function backbeatPhase(
  spectral: SpectralFeatures,
  beatTime: number,
  period: number,
  lastBeat: number,
): 'beat' | 'half' | undefined {
  const frameRate = spectral.sampleRate / spectral.hop;
  const onset = rectifiedDetrend(spectral.fluxMid, Math.round(frameRate));
  const n = BACKBEAT_FOLD_BINS;
  const bins = new Float64Array(n);
  let total = 0;
  const end = Math.min(onset.length, Math.ceil((beatTime + (lastBeat + 1) * period) * frameRate));
  for (let i = Math.max(0, Math.floor(beatTime * frameRate)); i < end; i++) {
    const value = onset[i];
    if (value === 0) continue;
    const position = (((((i / frameRate - beatTime) / period) / 2) % 1) + 1) % 1 * n;
    const bin = Math.floor(position);
    const frac = position - bin;
    bins[bin % n] += value * (1 - frac);
    bins[(bin + 1) % n] += value * frac;
    total += value;
  }
  if (total === 0) return undefined;
  const smoothed = (b: number) => bins[(b - 1 + n) % n] + 2 * bins[b] + bins[(b + 1) % n];
  let peak = 0;
  for (let b = 1; b < n; b++) if (smoothed(b) > smoothed(peak)) peak = b;
  const minDistance = Math.round((BACKBEAT_PEAK_DISTANCE / 2) * n);
  let second = -Infinity;
  for (let b = 0; b < n; b++) {
    const distance = Math.min((b - peak + n) % n, (peak - b + n) % n);
    if (distance >= minDistance) second = Math.max(second, smoothed(b));
  }
  const sharpness = smoothed(peak) / ((4 * total) / n);
  if (sharpness < MIN_BACKBEAT_SHARPNESS || smoothed(peak) < MIN_BACKBEAT_DOMINANCE * second) return undefined;
  const offset = parabolicOffset(smoothed((peak - 1 + n) % n), smoothed(peak), smoothed((peak + 1) % n));
  // Phase in beats, 0–2; only the position within a beat matters here.
  const inBeat = ((((peak + offset) / n) * 2) % 1 + 1) % 1;
  if (Math.abs(inBeat - 0.5) <= BACKBEAT_PHASE_TOLERANCE) return 'half';
  if (inBeat <= BACKBEAT_PHASE_TOLERANCE || inBeat >= 1 - BACKBEAT_PHASE_TOLERANCE) return 'beat';
  return undefined;
}

/**
 * The hit in an averaged envelope (±half a beat around its beats): the middle of the steepest
 * rise over TRANSIENT_RISE_S within ±`reach` s of the centre, relative to the centre. Averaged
 * over hundreds of beats, the element locked to the beat keeps its attack while a louder hat or
 * clap with any timing spread smears, so steepness, not level, names the hit. Null when nothing
 * in the window climbs MIN_TRANSIENT_RISE of the window's range within TRANSIENT_RISE_S. `rise` is
 * how far it climbs there: on the same beats, a better clock smears the hit less and rises more.
 */
function steepestRise(average: Float64Array, reach: number): { offset: number; rise: number } | null {
  const half = (average.length - 1) / 2;
  const samples = Math.max(1, Math.round(reach * KICK_ENVELOPE_RATE));
  const step = Math.max(1, Math.round(TRANSIENT_RISE_S * KICK_ENVELOPE_RATE));
  const lo = Math.max(step, half - samples);
  const hi = Math.min(average.length - 1, half + samples);
  let floor = Infinity;
  let top = -Infinity;
  for (let i = Math.max(0, lo - samples); i <= hi; i++) {
    floor = Math.min(floor, average[i]);
    top = Math.max(top, average[i]);
  }
  if (!(top > floor)) return null;
  let best = -1;
  let bestRise = MIN_TRANSIENT_RISE * (top - floor);
  for (let i = lo; i <= hi; i++) {
    const rise = average[i] - average[i - step];
    if (rise > bestRise) {
      bestRise = rise;
      best = i;
    }
  }
  if (best < 0) return null;
  return { offset: (best - step / 2 - half) / KICK_ENVELOPE_RATE, rise: bestRise };
}

/**
 * How percussive the low band is on a grid: mean envelope just after each beat, and how far
 * it has decayed (dB) 120–200 ms later. Beats without low-band energy are skipped.
 */
function lowBandPunch(
  envelope: KickEnvelope,
  beatTime: number,
  period: number,
  lastBeat: number,
): { early: number; decayDb: number } {
  const mean = (from: number, to: number) => {
    let sum = 0;
    let n = 0;
    for (let t = from; t < to; t += 1 / envelope.rate) {
      sum += envelopeAt(envelope, t);
      n++;
    }
    return n ? sum / n : 0;
  };
  let early = 0;
  let late = 0;
  let beats = 0;
  for (let k = 0; k <= lastBeat; k++) {
    const t = beatTime + k * period;
    const e = mean(t + PUNCH_EARLY[0], t + PUNCH_EARLY[1]);
    if (e <= 0) continue;
    early += e;
    late += mean(t + PUNCH_LATE[0], t + PUNCH_LATE[1]);
    beats++;
  }
  if (beats === 0) return { early: 0, decayDb: 0 };
  return { early: early / beats, decayDb: 10 * Math.log10(early / Math.max(late, 1e-12)) };
}

/** Where the average kick crosses halfway from its floor to its peak, relative to the beat. */
function kickOnset(template: Float64Array): number {
  return kickAttack(template) ?? 0;
}

/**
 * Attack of an averaged hit (±half a beat around its beats): where it crosses halfway from
 * its floor to its peak within `reachBeats` of the centre (an eighth of a beat by default),
 * relative to the centre. Null without a clear hit.
 */
function kickAttack(average: Float64Array, reachBeats = 0.125, minPunch = MIN_WINDOW_PUNCH): number | null {
  const half = (average.length - 1) / 2;
  const reach = Math.max(2, Math.round(2 * half * reachBeats));
  let peak = half;
  for (let i = half - reach; i <= half + reach; i++) if (average[i] > average[peak]) peak = i;
  let floor = average[peak];
  for (let i = Math.max(0, peak - 2 * reach); i <= peak; i++) floor = Math.min(floor, average[i]);
  if (average[peak] <= floor * minPunch) return null;

  const level = floor + 0.5 * (average[peak] - floor);
  for (let i = peak; i > 0; i--) {
    if (average[i - 1] < level) {
      const frac = (level - average[i - 1]) / (average[i] - average[i - 1]);
      return (i - 1 + frac - half) / KICK_ENVELOPE_RATE;
    }
  }
  return null;
}

/**
 * Lag of a window's averaged kicks against the track's average kick (normalised
 * cross-correlation over ±a quarter beat around the beat).
 */
function measureWindow(
  envelope: KickEnvelope,
  template: Float64Array,
  predicted: number[],
  search: number,
): { offset: number; weight: number } {
  const templateHalf = (template.length - 1) / 2;
  const segment = Math.max(2, Math.round(templateHalf / 2));
  const reach = Math.max(2, Math.round(search * envelope.rate));
  const windowHalf = segment + reach;

  const average = new Float64Array(2 * windowHalf + 1);
  for (const time of predicted) addAround(envelope, time, windowHalf, average);

  const length = 2 * segment + 1;
  const reference = template.subarray(templateHalf - segment, templateHalf + segment + 1);
  const referenceMean = reference.reduce((s, v) => s + v, 0) / length;
  let referenceNorm = 0;
  for (const v of reference) referenceNorm += (v - referenceMean) ** 2;
  referenceNorm = Math.sqrt(referenceNorm);

  const correlations = new Float64Array(2 * reach + 1);
  for (let lag = -reach; lag <= reach; lag++) {
    const start = reach + lag;
    let sum = 0;
    let sumSquares = 0;
    let dot = 0;
    for (let i = 0; i < length; i++) {
      const w = average[start + i];
      sum += w;
      sumSquares += w * w;
      dot += (reference[i] - referenceMean) * w;
    }
    const spread = Math.sqrt(Math.max(0, sumSquares - (sum * sum) / length));
    correlations[lag + reach] = referenceNorm > 0 && spread > 0 ? dot / (referenceNorm * spread) : 0;
  }

  let best = 0;
  for (let i = 1; i < correlations.length; i++) if (correlations[i] > correlations[best]) best = i;
  const refined =
    best > 0 && best < correlations.length - 1
      ? best + parabolicOffset(correlations[best - 1], correlations[best], correlations[best + 1])
      : best;

  // Windows without kicks (breakdowns) correlate by chance; require a real bump too.
  const central = average.subarray(windowHalf - segment / 2, windowHalf + segment / 2 + 1);
  const punch = Math.max(...central) / (median(average) + 1e-12);
  const correlation = correlations[best];
  return {
    offset: (refined - reach) / envelope.rate,
    weight: correlation >= MIN_WINDOW_CORRELATION && punch >= MIN_WINDOW_PUNCH ? correlation : 0,
  };
}

function measureGridWindows(
  envelope: KickEnvelope,
  template: Float64Array,
  beatTime: number,
  period: number,
  lastBeat: number,
  search: number,
): WindowMeasurement[] {
  const windows: WindowMeasurement[] = [];
  for (let first = 0; first + WINDOW_BEATS - 1 <= lastBeat; first += WINDOW_HOP_BEATS) {
    const predicted = Array.from({ length: WINDOW_BEATS }, (_, i) => beatTime + (first + i) * period);
    const { offset, weight } = measureWindow(envelope, template, predicted, search);
    windows.push({ beat: first + (WINDOW_BEATS - 1) / 2, offset, weight });
  }
  return windows;
}

/** True when consecutive measured windows sit off the fitted line by more than LOCAL_SHIFT_MS. */
function hasLocalShift(windows: WindowMeasurement[], fit: LineFit): boolean {
  let run = 0;
  for (const w of windows) {
    if (w.weight === 0) continue;
    const residual = w.offset - (fit.intercept + fit.slope * (w.beat - fit.beatMean));
    run = Math.abs(residual) * 1000 > LOCAL_SHIFT_MS ? run + 1 : 0;
    if (run >= LOCAL_SHIFT_WINDOWS) return true;
  }
  return false;
}

interface LineFit {
  /** Offset at `beatMean`. */
  intercept: number;
  /** Offset change per beat (period correction). */
  slope: number;
  beatMean: number;
  rmsResidual: number;
  accepted: WindowMeasurement[];
}

/** Windows a line needs; two still correct the period of a short clip (a test slice, a loop), where the fold alone is only good to ~0.2%. */
const MIN_FIT_WINDOWS = 2;

/** Weighted least squares of offset against beat, dropping outliers. */
function fitRobustLine(windows: WindowMeasurement[]): LineFit | null {
  let accepted = windows.filter((w) => w.weight > 0);
  let fit: LineFit | null = null;

  for (let round = 0; round < 3; round++) {
    if (accepted.length < MIN_FIT_WINDOWS) return fit;
    const totalWeight = accepted.reduce((s, w) => s + w.weight, 0);
    const beatMean = accepted.reduce((s, w) => s + w.weight * w.beat, 0) / totalWeight;
    const offsetMean = accepted.reduce((s, w) => s + w.weight * w.offset, 0) / totalWeight;
    let sxy = 0;
    let sxx = 0;
    for (const w of accepted) {
      sxy += w.weight * (w.beat - beatMean) * (w.offset - offsetMean);
      sxx += w.weight * (w.beat - beatMean) ** 2;
    }
    const slope = sxx > 0 ? sxy / sxx : 0;
    const residual = (w: WindowMeasurement) => w.offset - (offsetMean + slope * (w.beat - beatMean));
    const rms = Math.sqrt(accepted.reduce((s, w) => s + w.weight * residual(w) ** 2, 0) / totalWeight);
    fit = { intercept: offsetMean, slope, beatMean, rmsResidual: rms, accepted };

    const spread = 1.4826 * median(accepted.map((w) => Math.abs(residual(w))));
    const limit = Math.max(MIN_OUTLIER_LIMIT, 3 * spread);
    const kept = accepted.filter((w) => Math.abs(residual(w)) <= limit);
    if (kept.length === accepted.length) break;
    accepted = kept;
  }
  return fit;
}

/** Beats per coarse tracking window: short, so drift inside one window stays small. */
const COARSE_WINDOW_BEATS = 4;
/** Beats of a coarse window that must each show the kick, so a pad swell can't pass. */
const COARSE_MIN_KICKS = 3;
/** Measurements used to extrapolate drift. */
const DRIFT_HISTORY = 6;
/**
 * Fastest drift the tracker follows, as a share of the period per beat (a tempo 4% off the
 * track's average). Without a cap, kicks alternating with an off-beat bass read as a steady
 * half-beat slip per window: a phantom tempo 8/7 of the real one.
 */
const MAX_DRIFT = 0.04;
/** A kick-less stretch longer than this splits tracking into separate segments. */
const MAX_GAP_BEATS = 16;
/** Shorter segments are isolated hits (a pad swell in a breakdown) and are dropped. */
const MIN_SEGMENT_WINDOWS = 3;
/** Anchor windows: short with a small hop, so anchors sit close to where kicks return. */
const ANCHOR_WINDOW_BEATS = 8;
const ANCHOR_HOP_BEATS = 4;

interface DriftPoint {
  beat: number;
  /** Kick position minus the straight-grid beat position, seconds. */
  offset: number;
}

/**
 * For drifting tempo: measured beat positions, one per window. Kicks are first located
 * template-free (peak of the envelope averaged over 4 beats, within half a beat of the straight
 * grid) and unwrapped against the recent drift. Long kick-less stretches split the track into
 * segments, joined by extrapolating both sides to the middle of the gap so beat indices stay
 * consistent. Every window is then re-measured against a sharp average kick built on the
 * measured positions.
 */
function trackAnchors(
  envelope: KickEnvelope,
  beatTime: number,
  period: number,
  lastBeat: number,
): GridAnchor[] {
  const segments = joinSegments(trackSegments(envelope, beatTime, period, lastBeat), period);
  const coarse = segments.flat().map((p) => ({ beat: p.beat, time: beatTime + p.beat * period + p.offset }));
  if (coarse.length < 2) return coarse;

  // Re-measure against an average kick built on the current positions; the second round
  // starts from sharper positions, so its template is sharper too.
  let anchors: GridAnchor[] = coarse;
  for (let round = 0; round < 2 && anchors.length >= 2; round++) {
    const clock = anchoredClock(anchors, period);
    const aligned = averageKick(
      envelope,
      Array.from({ length: lastBeat + 1 }, (_, k) => clock.timeOf(k)),
      period,
    );
    const onset = kickOnset(aligned);
    const refined: GridAnchor[] = [];
    for (let first = 0; first + ANCHOR_WINDOW_BEATS - 1 <= lastBeat; first += ANCHOR_HOP_BEATS) {
      const predicted = Array.from({ length: ANCHOR_WINDOW_BEATS }, (_, i) => clock.timeOf(first + i));
      const { offset, weight } = measureWindow(envelope, aligned, predicted, period / 8);
      if (weight === 0) continue;
      const centre = first + (ANCHOR_WINDOW_BEATS - 1) / 2;
      refined.push({ beat: centre, time: clock.timeOf(centre) + offset + onset });
    }
    anchors = refined;
  }
  return anchors;
}

/** Template-free kick offsets per 4-beat window, unwrapped into continuous segments. */
function trackSegments(
  envelope: KickEnvelope,
  beatTime: number,
  period: number,
  lastBeat: number,
): DriftPoint[][] {
  const half = Math.round((period / 2) * envelope.rate);
  const segments: DriftPoint[][] = [];
  let current: DriftPoint[] = [];

  for (let first = 0; first + COARSE_WINDOW_BEATS - 1 <= lastBeat; first += COARSE_WINDOW_BEATS) {
    const beats = Array.from({ length: COARSE_WINDOW_BEATS }, (_, i) => {
      const segment = new Float64Array(2 * half + 1);
      addAround(envelope, beatTime + (first + i) * period, half, segment);
      return segment;
    });
    const average = beats.reduce((sum, segment) => sum.map((v, i) => v + segment[i]));
    let peak = 0;
    for (let i = 1; i < average.length; i++) if (average[i] > average[peak]) peak = i;
    const kicks = beats.filter((segment) => segment[peak] >= MIN_WINDOW_PUNCH * (median(segment) + 1e-12));
    if (kicks.length < COARSE_MIN_KICKS) continue;

    const beat = first + (COARSE_WINDOW_BEATS - 1) / 2;
    const offset = (peak - half) / envelope.rate;
    const previous = current[current.length - 1];
    if (previous && beat - previous.beat > MAX_GAP_BEATS) {
      segments.push(current);
      current = [];
    }
    const expected = extrapolateDrift(current.slice(-DRIFT_HISTORY), beat, period);
    const unwrapped = expected === null ? offset : offset + period * Math.round((expected - offset) / period);
    if (expected !== null && current.length >= 3 && Math.abs(unwrapped - expected) > period / 4) continue;
    current.push({ beat, offset: unwrapped });
  }
  if (current.length > 0) segments.push(current);
  return segments.filter((segment) => segment.length >= MIN_SEGMENT_WINDOWS);
}

/** Shifts each segment by whole beats so it meets the previous one in the middle of the gap. */
function joinSegments(segments: DriftPoint[][], period: number): DriftPoint[][] {
  const joined: DriftPoint[][] = [];
  for (const segment of segments) {
    const previous = joined[joined.length - 1];
    if (!previous) {
      joined.push(segment);
      continue;
    }
    const tail = previous.slice(-DRIFT_HISTORY);
    const head = segment.slice(0, DRIFT_HISTORY);
    const middle = (tail[tail.length - 1].beat + head[0].beat) / 2;
    const fromBefore = extrapolateDrift(tail, middle, period) ?? 0;
    const fromAfter = extrapolateDrift([...head].reverse(), middle, period) ?? 0;
    const shift = period * Math.round((fromBefore - fromAfter) / period);
    joined.push(segment.map((p) => ({ beat: p.beat, offset: p.offset + shift })));
  }
  return joined;
}

/**
 * Offset expected at `beat`, continuing from the last point at the median pairwise slope
 * (capped at MAX_DRIFT); null without history.
 */
function extrapolateDrift(points: DriftPoint[], beat: number, period: number): number | null {
  if (points.length === 0) return null;
  const last = points[points.length - 1];
  if (points.length === 1) return last.offset;
  const slopes: number[] = [];
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      slopes.push((points[j].offset - points[i].offset) / (points[j].beat - points[i].beat));
    }
  }
  const limit = MAX_DRIFT * period;
  return last.offset + Math.max(-limit, Math.min(limit, median(slopes))) * (beat - last.beat);
}
