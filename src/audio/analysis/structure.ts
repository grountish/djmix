import type { BeatClock } from './beatClock';
import { audibleAt, changeColumns, changeGains } from './change';
import { percentile, powerToDb } from './dsp';
import { frameAt, frameTime, type SpectralFeatures } from './spectrum';
import type { BarEnergies, Phrase, PhraseLabel } from './types';

const BEATS_PER_BAR = 4;
const PHRASE_BARS = 8;
/** The music before and after a bar line is compared over these many bars on each side. */
const CHANGE_SCALES = [4, 8];
/** Bars of music on each side a change needs to count. */
const CHANGE_CONTEXT_BARS = 4;
/** Beat-phase range treated as "between kicks" when measuring the bassline. */
const BASS_PHASE: [number, number] = [0.35, 0.95];
/** A bar has a bassline when its between-kick low end is within this of the track's loudest. */
const BASS_PRESENT_DB = 8;
/** Kick flux on the beats must exceed the bar's average kick flux by this factor… */
const KICK_BEAT_RATIO = 3;
/** …and reach this share of the track's typical kick, so near-silence doesn't count. */
const KICK_LEVEL_RATIO = 0.1;
/**
 * A track whose loud bars mostly fail that test has a broken beat: kicks off the beats, claps in
 * between. Its beat is then the drum pattern its loud bars share, compared in sixteenths.
 */
const STEADY_KICK_SHARE = 0.6;
const GROOVE_STEPS = 16;
/** A bar carries the pattern when its low-band hits correlate with it by this much… */
const GROOVE_MATCH = 0.5;
/** …and add up to this share of what the track's strong bars have. */
const GROOVE_LEVEL = 0.6;
/** A bar is "loud" within this of the track's loud bars. */
const LOUD_DB = 6;
/**
 * Where the first phrase line goes: tracks begin on a phrase, so another start needs the music's
 * word. The bonuses are shares of all the change in the track: the quarter of the phrase the
 * file starts on is given up only when another one holds half of all change more, and of the
 * two lines four bars apart the earlier one is taken unless the later has clearly more.
 */
const FILE_START_BONUS = 0.5;
const EARLIER_LINE_BONUS = 0.3;
/**
 * Cost of a phrase that isn't 8 bars long, against the gain of the changes it lets the grid
 * reach (1 = as strong as the track's strongest few). A 4-bar break inserted in a run of 8-bar
 * phrases is the common case; two bars more or less are rare, an odd number hardly ever happens.
 */
const HALF_PHRASE_COST = 1.5;
const EVEN_PHRASE_COST = 2.8;
const ODD_PHRASE_COST = 4;
/** The longest irregular phrase considered; past it the grid has simply moved on. */
const MAX_IRREGULAR_BARS = 15;

interface BarFeatures {
  energies: BarEnergies;
  totalDb: number[];
  /** Mean kick flux on the beats. */
  kick: number[];
  /** Beat kick flux relative to the bar's average kick flux. */
  kickRatio: number[];
  /** Strength of the low and mid hits (kick; clap, snare): the root of each beat's strongest, averaged. */
  lowHits: number[];
  midHits: number[];
  /** Strongest low-band onset around each sixteenth of the bar. */
  groove: Float64Array[];
}

interface BlockState {
  kick: boolean;
  bass: boolean;
  loud: boolean;
}

/**
 * Bar energies plus phrase sections. Each bar is classified (kick, bassline, loudness), the
 * classification is taken by majority over the 8-bar phrase grid, and runs of equal blocks
 * become sections labelled by where they sit around the full-energy parts.
 */
export function analyzeStructure(
  spectral: SpectralFeatures,
  clock: BeatClock,
  downbeat: number,
  duration: number,
): { bars: BarEnergies; phrases: Phrase[] } {
  let barCount = 0;
  while (clock.timeOf(downbeat + (barCount + 1) * BEATS_PER_BAR) <= duration) barCount++;
  const features = measureBars(spectral, clock, downbeat, barCount);
  if (barCount < 2) return { bars: features.energies, phrases: [] };

  const starts = choosePhraseLines(barLineGains(features), barCount);

  const flags = classifyBars(features);
  const blocks = starts.map((start, i) => {
    const end = starts[i + 1] ?? barCount;
    const majority = (key: keyof BlockState) => {
      let count = 0;
      for (let bar = start; bar < end; bar++) if (flags[bar][key]) count++;
      return count * 2 >= end - start;
    };
    return { start, end, state: { kick: majority('kick'), bass: majority('bass'), loud: majority('loud') } };
  });

  return { bars: features.energies, phrases: labelBlocks(features, blocks) };
}

export function measureBars(
  spectral: SpectralFeatures,
  clock: BeatClock,
  downbeat: number,
  barCount: number,
): BarFeatures {
  const energies: BarEnergies = { lowDb: [], midDb: [], highDb: [], bassDb: [] };
  const features: BarFeatures = { energies, totalDb: [], kick: [], kickRatio: [], lowHits: [], midHits: [], groove: [] };

  for (let b = 0; b < barCount; b++) {
    const firstBeat = downbeat + b * BEATS_PER_BAR;
    const firstFrame = Math.max(0, frameAt(spectral, clock.timeOf(firstBeat)));
    const lastFrame = Math.min(spectral.frames, frameAt(spectral, clock.timeOf(firstBeat + BEATS_PER_BAR)));
    const frames = Math.max(1, lastFrame - firstFrame);
    let low = 0;
    let mid = 0;
    let high = 0;
    let bass = 0;
    let bassFrames = 0;
    let kickFlux = 0;

    for (let f = firstFrame; f < lastFrame; f++) {
      low += spectral.lowPower[f];
      mid += spectral.midPower[f];
      high += spectral.highPower[f];
      kickFlux += spectral.fluxLow[f];
      const beatPosition = clock.beatAt(frameTime(spectral, f));
      const beatPhase = beatPosition - Math.floor(beatPosition);
      if (beatPhase >= BASS_PHASE[0] && beatPhase < BASS_PHASE[1]) {
        bass += spectral.lowPower[f];
        bassFrames++;
      }
    }

    let kickSum = 0;
    let lowHits = 0;
    let midHits = 0;
    for (let beat = 0; beat < BEATS_PER_BAR; beat++) {
      const f = frameAt(spectral, clock.timeOf(firstBeat + beat));
      const next = Math.max(f + 1, frameAt(spectral, clock.timeOf(firstBeat + beat + 1)));
      let lowHit = 0;
      let midHit = 0;
      for (let g = Math.max(0, f); g < next && g < spectral.frames; g++) {
        lowHit = Math.max(lowHit, spectral.fluxLow[g]);
        midHit = Math.max(midHit, spectral.fluxMid[g]);
      }
      lowHits += Math.sqrt(lowHit);
      midHits += Math.sqrt(midHit);
      let peak = 0;
      for (let g = Math.max(0, f - 1); g <= f + 1 && g < spectral.frames; g++) {
        peak = Math.max(peak, spectral.fluxLow[g]);
      }
      kickSum += peak;
    }

    const groove = new Float64Array(GROOVE_STEPS);
    const stepBeats = BEATS_PER_BAR / GROOVE_STEPS;
    for (let step = 0; step < GROOVE_STEPS; step++) {
      const from = Math.max(0, frameAt(spectral, clock.timeOf(firstBeat + (step - 0.5) * stepBeats)));
      const to = Math.max(from + 1, frameAt(spectral, clock.timeOf(firstBeat + (step + 0.5) * stepBeats)));
      for (let f = from; f < to && f < spectral.frames; f++) groove[step] = Math.max(groove[step], spectral.fluxLow[f]);
    }

    energies.lowDb.push(round1(powerToDb(low / frames)));
    energies.midDb.push(round1(powerToDb(mid / frames)));
    energies.highDb.push(round1(powerToDb(high / frames)));
    energies.bassDb.push(round1(powerToDb(bass / Math.max(1, bassFrames))));
    features.totalDb.push(powerToDb((low + mid + high) / frames));
    features.kick.push(kickSum / BEATS_PER_BAR);
    features.kickRatio.push(kickSum / BEATS_PER_BAR / (kickFlux / frames + 1e-9));
    features.lowHits.push(lowHits / BEATS_PER_BAR);
    features.midHits.push(midHits / BEATS_PER_BAR);
    features.groove.push(groove);
  }
  return features;
}

export function classifyBars(features: BarFeatures): BlockState[] {
  const loudRef = percentile(features.totalDb, 90);
  const bassRef = percentile(features.energies.bassDb, 90);
  const kickRef = percentile(features.kick, 90) || 1;
  const loud = features.totalDb.map((db) => db >= loudRef - LOUD_DB);
  const steady = features.kick.map((kick, bar) => features.kickRatio[bar] >= KICK_BEAT_RATIO && kick >= KICK_LEVEL_RATIO * kickRef);
  const loudBars = loud.filter(Boolean).length;
  const steadyTrack = loud.filter((isLoud, bar) => isLoud && steady[bar]).length >= STEADY_KICK_SHARE * loudBars;
  const broken = steadyTrack ? null : brokenBeatBars(features.groove, loud);
  return loud.map((isLoud, bar) => ({
    kick: steady[bar] || (broken?.[bar] ?? false),
    bass: features.energies.bassDb[bar] >= bassRef - BASS_PRESENT_DB,
    loud: isLoud,
  }));
}

/**
 * Bars that carry the track's own drum pattern: the average of its loud bars, of the odd and the
 * even ones apart (two-bar patterns are common). A bassline without the drums has other hits and
 * fewer of them; a breakdown has hardly any.
 */
function brokenBeatBars(groove: Float64Array[], loud: boolean[]): boolean[] {
  const total = groove.map((steps) => steps.reduce((a, b) => a + b, 0));
  const strong = percentile(total.filter((_, bar) => loud[bar]), 75);
  if (!(strong > 0)) return groove.map(() => false);
  const patterns = [0, 1].map((parity) => {
    const sum = new Float64Array(GROOVE_STEPS);
    groove.forEach((steps, bar) => {
      if (loud[bar] && bar % 2 === parity && total[bar] >= GROOVE_LEVEL * strong) steps.forEach((v, step) => (sum[step] += v));
    });
    return sum;
  });
  return groove.map(
    (steps, bar) => total[bar] >= GROOVE_LEVEL * strong && patterns.some((pattern) => correlation(steps, pattern) >= GROOVE_MATCH),
  );
}

/**
 * How much the arrangement changes at each bar line (see `changeGains`): the level of each band,
 * the bassline, the strength of the drums. Left out: lines next to near-silence (a fade-in reads
 * as the biggest change of the track), and the last bars (a fade or an edit stops wherever it
 * stops, which says nothing about the phrases).
 */
function barLineGains(features: BarFeatures): number[] {
  const { lowDb, midDb, highDb, bassDb } = features.energies;
  const audible = audibleAt(features.totalDb);
  const usable = audible.length - Math.max(...CHANGE_SCALES) + 1;
  return changeGains(changeColumns([lowDb, midDb, highDb, bassDb], [features.lowHits, features.midHits]), {
    scales: CHANGE_SCALES,
    context: CHANGE_CONTEXT_BARS,
    atOnce: (column, bar, before) => column[bar] - before,
    reach: 1,
    counts: (bar) => bar < usable && audible.slice(Math.max(0, bar - CHANGE_CONTEXT_BARS), bar + CHANGE_CONTEXT_BARS).every(Boolean),
  });
}

/**
 * Phrase lines (bar 0 first): an 8-bar grid that follows the changes, and moves where the
 * music does. `gains` is how much changes at each bar line (see `barLineGains`).
 *
 * First the start of the grid, from all of the track's changes together: a stretch of another
 * length before the first line is a lead-in most tracks don't have, so it takes most of the
 * changes to put one there (a single change that sits elsewhere is a fill or a voice coming in).
 * Then the lines after it, where a phrase of another length (a 4-bar break, a 2-bar fill) is
 * allowed if the changes it lets the later lines meet make up for its cost.
 */
export function choosePhraseLines(gains: number[], barCount: number): number[] {
  const first = firstPhraseLine(gains);
  if (first >= barCount) return [0];
  const cost = (bars: number) => {
    if (bars === PHRASE_BARS) return 0;
    if (bars === PHRASE_BARS / 2 || bars === (3 * PHRASE_BARS) / 2) return HALF_PHRASE_COST;
    return bars % 2 === 0 ? EVEN_PHRASE_COST : ODD_PHRASE_COST;
  };

  // best[b]: the highest score of a grid with a line on bar b; from[b]: the line before it.
  const best = new Array<number>(barCount).fill(-Infinity);
  const from = new Array<number>(barCount).fill(0);
  best[first] = 0;
  for (let bar = first + 1; bar < barCount; bar++) {
    for (let bars = 1; bars <= MAX_IRREGULAR_BARS && bar - bars >= first; bars++) {
      const score = best[bar - bars] - cost(bars) + gains[bar];
      if (score > best[bar]) {
        best[bar] = score;
        from[bar] = bar - bars;
      }
    }
  }
  let last = Math.max(first, barCount - MAX_IRREGULAR_BARS);
  for (let bar = last + 1; bar < barCount; bar++) if (best[bar] > best[last]) last = bar;
  const lines: number[] = [];
  for (let bar = last; bar > 0; bar = from[bar]) lines.push(bar);
  lines.reverse();
  // Past the last change that counted, the grid runs on regularly to the end.
  for (let bar = last + PHRASE_BARS; bar < barCount; bar += PHRASE_BARS) lines.push(bar);
  return [0, ...lines];
}

/** The first line after bar 0 (1 to 8): 8 when the phrases run from bar 0. */
function firstPhraseLine(gains: number[]): number {
  const total = gains.reduce((sum, gain) => sum + gain, 0) || 1;
  // Share of the change on every `every`th bar, from bar `offset` on.
  const share = (offset: number, every: number) =>
    gains.reduce((sum, gain, bar) => ((bar - offset) % every === 0 ? sum + gain : sum), 0) / total;

  let quarter = 0;
  let most = share(0, PHRASE_BARS / 2) + FILE_START_BONUS;
  for (let offset = 1; offset < PHRASE_BARS / 2; offset++) {
    const held = share(offset, PHRASE_BARS / 2);
    if (held > most) [quarter, most] = [offset, held];
  }
  const later = quarter + PHRASE_BARS / 2;
  const offset = share(later, PHRASE_BARS) > share(quarter, PHRASE_BARS) + EARLIER_LINE_BONUS ? later : quarter;
  return offset || PHRASE_BARS;
}

function labelBlocks(
  features: BarFeatures,
  blocks: { start: number; end: number; state: BlockState }[],
): Phrase[] {
  // Runs of 8-bar blocks with the same state form one section. A block of another length (the
  // pickup before the first line, a break that moves the grid, the end) stands alone, so every
  // phrase line can be read back off the sections (see `phraseLines` in mixPoints).
  const regular = (b: { start: number; end: number }) => (b.end - b.start) % PHRASE_BARS === 0;
  const sections: { start: number; end: number; state: BlockState }[] = [];
  for (const block of blocks) {
    const previous = sections[sections.length - 1];
    const same =
      previous &&
      regular(previous) &&
      regular(block) &&
      previous.state.kick === block.state.kick &&
      previous.state.bass === block.state.bass &&
      previous.state.loud === block.state.loud;
    if (same) previous.end = block.end;
    else sections.push({ ...block, state: { ...block.state } });
  }

  const fullBy = (test: (s: BlockState) => boolean) => sections.map((s) => test(s.state));
  let isFull = fullBy((s) => s.kick && s.bass && s.loud);
  if (!isFull.some(Boolean)) isFull = fullBy((s) => s.kick && s.loud);
  if (!isFull.some(Boolean)) isFull = fullBy((s) => s.loud);
  const firstFull = isFull.indexOf(true);
  const lastFull = isFull.lastIndexOf(true);

  return sections.map((section, i): Phrase => {
    const bars = section.end - section.start;
    let label: PhraseLabel;
    if (isFull[i]) label = 'drop';
    else if (i < firstFull) label = 'intro';
    else if (i > lastFull) label = 'outro';
    else {
      const half = section.start + Math.floor(bars / 2);
      const risingHighs =
        bars >= 2 &&
        average(features.energies.highDb, half, section.end) >
          average(features.energies.highDb, section.start, half) + 2;
      label = isFull[i + 1] && risingHighs ? 'build' : 'breakdown';
    }
    return {
      startBar: section.start,
      bars,
      label,
      hasKick: section.state.kick,
      hasBass: section.state.bass,
      energyDb: round1(average(features.totalDb, section.start, section.end)),
    };
  });
}

function average(values: number[], from: number, to: number): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += values[i];
  return sum / Math.max(1, to - from);
}

/** Pearson correlation; 0 when either side is flat. */
function correlation(a: Float64Array, b: Float64Array): number {
  const centred = (v: Float64Array) => {
    const mean = v.reduce((x, y) => x + y, 0) / v.length;
    return v.map((x) => x - mean);
  };
  return cosine(centred(a), centred(b));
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

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}
