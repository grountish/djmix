import type { SpectralFeatures } from './spectrum';

const MIN_BPM = 60;
const MAX_BPM = 200;
const BPM_STEP = 0.1;

/** Tempo prior: log-normal around 120 BPM, one octave wide. Breaks half/double-time ties. */
const PRIOR_CENTRE_BPM = 120;
const PRIOR_OCTAVES = 1;

/** Weights of the beat-period multiples summed for each tempo candidate. */
const HARMONIC_WEIGHTS = [1, 0.5, 0.25, 0.125];

const NORMALIZED_BPM_MIN = 85;
const NORMALIZED_BPM_MAX = 175;

/** Folds half/double-time readings into the 85–175 BPM octave. */
export function normalizeBpm(bpm: number): number {
  let normalized = bpm;
  while (normalized < NORMALIZED_BPM_MIN && normalized * 2 <= MAX_BPM) normalized *= 2;
  while (normalized > NORMALIZED_BPM_MAX && normalized / 2 >= MIN_BPM) normalized /= 2;
  return normalized;
}

/** A tagged tempo counts as naming an octave of the estimate when it is within this ratio of one. */
const HINT_TOLERANCE = 0.06;

/**
 * The octave of `bpm` (half, as is, double) that a tagged tempo names, when it names one
 * within the tolerance; otherwise `bpm` unchanged. Octave choice is where the estimate goes
 * wrong on real tracks (half-time readings of 140–170 BPM material, double-time of slow
 * house); a tag written by a DAW or a download tool settles it, while a tag at another ratio
 * (3:2, 4:3: a different rhythm reading) is left alone.
 */
export function applyTempoHint(bpm: number, hintBpm: number | undefined): number {
  if (hintBpm === undefined || !(hintBpm > 0) || !Number.isFinite(hintBpm)) return bpm;
  let best = bpm;
  let bestDistance = Infinity;
  for (const factor of [0.5, 1, 2]) {
    const candidate = bpm * factor;
    if (candidate < MIN_BPM / 2 || candidate > MAX_BPM * 2) continue;
    const distance = Math.abs(Math.log(candidate / hintBpm));
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return bestDistance <= Math.log(1 + HINT_TOLERANCE) ? best : bpm;
}

/** Coarse tempo (±0.5%) from the autocorrelation of an onset-strength envelope. */
export function estimateTempo(onset: Float32Array, frameRate: number): number {
  const odf = rectifiedDetrend(onset, Math.round(frameRate));

  const maxLag = Math.ceil((HARMONIC_WEIGHTS.length * 60 * frameRate) / MIN_BPM) + 2;
  const ac = new Float64Array(maxLag + 1);
  for (let lag = 0; lag <= maxLag; lag++) {
    let sum = 0;
    for (let i = 0; i + lag < odf.length; i++) sum += odf[i] * odf[i + lag];
    ac[lag] = sum;
  }
  if (ac[0] === 0) return PRIOR_CENTRE_BPM;

  const acAt = (lag: number) => {
    const i = Math.floor(lag);
    const frac = lag - i;
    return ac[i] * (1 - frac) + ac[i + 1] * frac;
  };

  let bestBpm = PRIOR_CENTRE_BPM;
  let bestScore = -Infinity;
  for (let bpm = MIN_BPM; bpm <= MAX_BPM; bpm += BPM_STEP) {
    const period = (60 * frameRate) / bpm;
    let score = 0;
    HARMONIC_WEIGHTS.forEach((weight, m) => {
      score += weight * acAt((m + 1) * period);
    });
    const octaves = Math.log2(bpm / PRIOR_CENTRE_BPM) / PRIOR_OCTAVES;
    score *= Math.exp(-0.5 * octaves * octaves);
    if (score > bestScore) {
      bestScore = score;
      bestBpm = bpm;
    }
  }
  return normalizeBpm(bestBpm);
}

/** Subtracts a moving average and keeps the positive part: rhythm without level changes. */
export function rectifiedDetrend(x: Float32Array, window: number): Float32Array {
  const out = new Float32Array(x.length);
  const half = Math.max(1, Math.floor(window / 2));
  let sum = 0;
  let count = 0;
  let lo = 0;
  let hi = -1;
  for (let i = 0; i < x.length; i++) {
    while (hi < Math.min(x.length - 1, i + half)) sum += x[++hi], count++;
    while (lo < i - half) sum -= x[lo++], count--;
    const value = x[i] - sum / count;
    out[i] = value > 0 ? value : 0;
  }
  return out;
}

/*
 * Tempo classes. The autocorrelation confuses the beat with a dotted or triplet reading of it
 * (3:2, 4:3, 5:4): on a track whose hats or bass run in eighths or sixteenths, every harmonic of
 * the wrong tempo still lands on an onset peak, and the prior around 120 BPM then decides. The
 * beat is told apart by folding the kick onsets over one candidate beat and over one candidate
 * bar: on the true tempo they pile up on a few phases, on a 3:2 reading they spread over three.
 * Members of a class are an octave apart (the same beats counted in halves or doubles).
 */
const RATIO_CLASSES: number[][] = [
  [2 / 3, 4 / 3],
  [3 / 4, 3 / 2],
  [4 / 5, 8 / 5],
  [5 / 4, 5 / 8],
];
/** Both folds must be this much sharper on the other class for it to win over the estimate… */
const CLASS_MARGIN = 1.1;
/** …unless the file's tag names that class, when the two margins only need to multiply to this. */
const TAGGED_CLASS_MARGIN = 1.2;
const CLASS_SEARCH = 0.02;
const CLASS_COARSE_STEP_BPM = 0.05;
const CLASS_FINE_STEP_BPM = 0.005;
const BEAT_FOLD_BINS = 48;
const BAR_FOLD_BINS = 64;
const BEATS_PER_BAR = 4;

/**
 * The tempo estimate moved to another tempo class (3:2, 4:3, 5:4 of it) when the kick onsets
 * fold more sharply there, both per beat and per bar (see RATIO_CLASSES); the octave within
 * the class is left to `normalizeBpm` and the tag. `hintBpm` is the tagged tempo, if any.
 */
export function refineTempoClass(bpm: number, spectral: SpectralFeatures, hintBpm?: number): number {
  const frameRate = spectral.sampleRate / spectral.hop;
  const kick = rectifiedDetrend(spectral.fluxLow, Math.round(frameRate));
  const sharpness = (candidate: number) => ({
    beat: sharpestFold(kick, frameRate, candidate, 1, BEAT_FOLD_BINS),
    bar: sharpestFold(kick, frameRate, candidate, BEATS_PER_BAR, BAR_FOLD_BINS),
  });
  const own = sharpness(bpm);
  let best = { bpm, beat: 1, bar: 1, tagged: false };
  for (const members of RATIO_CLASSES) {
    let beat = 0;
    let bar = 0;
    let classBpm = bpm;
    for (const ratio of members) {
      const candidate = bpm * ratio;
      if (candidate < MIN_BPM / 2 || candidate > MAX_BPM * 2) continue;
      const fold = sharpness(candidate);
      if (fold.beat.score > beat) {
        beat = fold.beat.score;
        classBpm = fold.beat.bpm;
      }
      bar = Math.max(bar, fold.bar.score);
    }
    const beatRatio = beat / Math.max(own.beat.score, 1e-9);
    const barRatio = bar / Math.max(own.bar.score, 1e-9);
    const tagged = hintBpm !== undefined && members.some((ratio) => tempoNamesOctave(bpm * ratio, hintBpm));
    const wins = (beatRatio >= CLASS_MARGIN && barRatio >= CLASS_MARGIN) || (tagged && beatRatio * barRatio >= TAGGED_CLASS_MARGIN);
    if (wins && beatRatio * barRatio > best.beat * best.bar) best = { bpm: classBpm, beat: beatRatio, bar: barRatio, tagged };
  }
  return best.bpm === bpm ? bpm : normalizeBpm(best.bpm);
}

/** True when `hintBpm` is within the hint tolerance of an octave of `bpm`. */
function tempoNamesOctave(bpm: number, hintBpm: number): boolean {
  if (!(hintBpm > 0) || !Number.isFinite(hintBpm)) return false;
  return [0.5, 1, 2].some((factor) => Math.abs(Math.log((bpm * factor) / hintBpm)) <= Math.log(1 + HINT_TOLERANCE));
}

/** Sharpest fold of `onset` over `beats` beats at a tempo within ±2% of `bpm`, coarse then fine. */
function sharpestFold(onset: Float32Array, frameRate: number, bpm: number, beats: number, bins: number): { bpm: number; score: number } {
  const scratch = new Float64Array(bins);
  const scan = (from: number, to: number, step: number, start: { bpm: number; score: number }) => {
    let best = start;
    for (let candidate = from; candidate <= to; candidate += step) {
      const score = foldSharpness(onset, (beats * 60 * frameRate) / candidate, scratch);
      if (score > best.score) best = { bpm: candidate, score };
    }
    return best;
  };
  const coarse = scan(bpm * (1 - CLASS_SEARCH), bpm * (1 + CLASS_SEARCH), CLASS_COARSE_STEP_BPM, { bpm, score: -Infinity });
  return scan(coarse.bpm - CLASS_COARSE_STEP_BPM, coarse.bpm + CLASS_COARSE_STEP_BPM, CLASS_FINE_STEP_BPM, coarse);
}

/** Peak of the onset curve wrapped around `periodFrames`, relative to a flat fold (1 = flat). */
function foldSharpness(onset: Float32Array, periodFrames: number, bins: Float64Array): number {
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
  if (total === 0) return 0;
  let peak = -Infinity;
  for (let b = 0; b < n; b++) peak = Math.max(peak, bins[(b - 1 + n) % n] + 2 * bins[b] + bins[(b + 1) % n]);
  return peak / ((4 * total) / n);
}
