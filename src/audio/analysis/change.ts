import { median, percentile } from './dsp';

/*
 * Where the arrangement changes: read at every bar line for the phrase grid (`structure.ts`) and
 * at every beat for the downbeat (`downbeat.ts`).
 */

/** A band this far below its own loud places is off; how far below doesn't matter. */
const BAND_FLOOR_DB = 24;
/** Smallest spread a band (dB) and a drum's hits are measured in, so a flat one stays flat. */
const MIN_BAND_SPREAD_DB = 3;
const MIN_HIT_SPREAD = 0.1;
/** Changes are measured against the average of the track's strongest few. */
const STRONGEST = 4;
/** Music this far below the track's loud places is near-silence or the bottom of a fade. */
const AUDIBLE_DB = 20;

export interface ChangeOptions {
  /** The music before and after a place is compared over these many places on each side. */
  scales: number[];
  /** Places of music needed on each side: against one or two, anything is new. */
  context: number;
  /** How much a column moves right at a place, whose usual level before it is `before`. */
  atOnce: (column: number[], at: number, before: number) => number;
  /** Only the highest of the places this far around counts: a change smears over its neighbours. */
  reach: number;
  /** Whether a place counts at all. */
  counts: (at: number) => boolean;
}

/** Levels (dB) and hit strengths (root of the onset strength) as columns that weigh alike. */
export function changeColumns(bands: number[][], hits: number[][]): number[][] {
  return [
    ...bands.map((band) => {
      const floor = percentile(band, 90) - BAND_FLOOR_DB;
      return inSpreads(band.map((db) => Math.max(db, floor)), MIN_BAND_SPREAD_DB);
    }),
    ...hits.map((hit) => inSpreads(hit, MIN_HIT_SPREAD)),
  ];
}

export function audibleAt(totalDb: number[]): boolean[] {
  const loud = percentile(totalDb, 90);
  return totalDb.map((db) => db >= loud - AUDIBLE_DB);
}

/**
 * How much the arrangement changes at each place, 1 being as much as at the track's strongest
 * few. Two readings, averaged: how different the music after it is from the music before it,
 * and how much of that arrives right there and stays, which tells the place from its neighbours.
 * Squared, so a few real changes outweigh many small ones inside phrases (a chord change every
 * bar, say).
 */
export function changeGains(columns: number[][], options: ChangeOptions): number[] {
  const { scales, context, atOnce, reach, counts } = options;
  const places = columns[0].length;
  const averages = columns.map(rangeAverage);
  const different = new Array<number>(places).fill(0);
  const sudden = new Array<number>(places).fill(0);
  for (let at = context; at + context <= places; at++) {
    for (const scale of scales) {
      const [from, to] = [Math.max(0, at - scale), Math.min(places, at + scale)];
      different[at] += Math.hypot(...averages.map((average) => average(at, to) - average(from, at)));
    }
    for (const column of columns) {
      const before = median(column.slice(at - context, at));
      const lasting = median(column.slice(at, at + context)) - before;
      const now = atOnce(column, at, before);
      if (lasting * now > 0) sudden[at] += Math.min(Math.abs(lasting), Math.abs(now));
    }
  }

  const gains = new Array<number>(places).fill(0);
  for (const change of [different, sudden]) {
    const isPeak = (at: number) => {
      for (let near = Math.max(0, at - reach); near <= Math.min(places - 1, at + reach); near++) if (change[near] > change[at]) return false;
      return change[at] > 0;
    };
    const peaks = change.map((value, at) => (isPeak(at) && counts(at) ? value : 0));
    const strongest = [...peaks].sort((a, b) => b - a).slice(0, STRONGEST).reduce((sum, v) => sum + v, 0) / STRONGEST;
    if (strongest > 0) peaks.forEach((peak, at) => (gains[at] += (peak / strongest) ** 2 / 2));
  }
  return gains;
}

/** The values in units of their own spread (at least `least`). */
function inSpreads(values: number[], least: number): number[] {
  const mean = values.reduce((sum, v) => sum + v, 0) / Math.max(1, values.length);
  const spread = Math.sqrt(values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / Math.max(1, values.length));
  return values.map((v) => v / Math.max(least, spread));
}

/** The average of `values` over any [from, to), from running sums. */
function rangeAverage(values: number[]): (from: number, to: number) => number {
  const sums = [0];
  for (const value of values) sums.push(sums[sums.length - 1] + value);
  return (from, to) => (sums[to] - sums[from]) / Math.max(1, to - from);
}
