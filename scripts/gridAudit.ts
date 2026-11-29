/**
 * Audits the analyser's beat grid against two outside referees, per library track:
 *   - Traktor's grid stored in the files' ID3 PRIV:TRAKTOR4 frame (BPM, AutoGrid marker), extracted
 *     by scripts/refs/traktor_tags.py into <refs>/traktor.json;
 *   - madmom's RNN beat + downbeat tracker (scripts/refs/run_madmom.py, a Python 3.10 venv with
 *     madmom from git), one <refs>/madmom/<fileName>.json per track.
 * Prints, per track, the tempo relation to each referee, the beat-phase offset (ms and beats; ±0.5
 * beat = the grid sits on the off-beats), madmom's phase concentration r (low = drifting tempo or a
 * quantised tempo on madmom's side), and a histogram of our beat index mod 4 at madmom's downbeats
 * (a peak away from 0 = the downbeat disagrees; 2 = half a bar). A referee can be wrong too: check a
 * disagreement at a section boundary before believing it (see the feature log, 2026-11-29).
 *
 *   npx tsx scripts/gridAudit.ts <refsDir> [--analyses <dir of analyze.ts --json files>] [--only name] [--json]
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { anchoredClock, constantClock, type BeatClock } from '../src/audio/analysis/beatClock';
import type { AudioAnalysis } from '../src/audio/analysis/types';

const refsDir = process.argv[2];
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : undefined;
const libPath = `${process.env.HOME}/Library/Application Support/djmix/track-library.json`;
interface LibTrack { fileName: string; filePath: string; tagBpm?: number; duration: number; analysis: AudioAnalysis | null; overrides?: unknown }
const lib = JSON.parse(readFileSync(libPath, 'utf-8')) as LibTrack[];
// --analyses <dir>: use fresh analyses (scripts/analyze.ts --json files in <dir>) instead of the library's
const analysesI = process.argv.indexOf('--analyses');
if (analysesI > 0) {
  const dir = process.argv[analysesI + 1];
  const fresh: Record<string, AudioAnalysis> = {};
  for (const f of require('fs').readdirSync(dir).filter((n: string) => n.endsWith('.json'))) Object.assign(fresh, JSON.parse(readFileSync(join(dir, f), 'utf-8')));
  for (const t of lib) { const a = fresh[t.fileName.normalize('NFC')] ?? fresh[t.fileName]; if (a) t.analysis = a; else console.log('no fresh analysis for', t.fileName); }
}
const traktor = JSON.parse(readFileSync(join(refsDir, 'traktor.json'), 'utf-8')) as Record<string, { bpm: number; grid_ms: number[]; transients: [number, number, number][] }>;

function clockOf(a: AudioAnalysis): BeatClock {
  const period = 60 / a.bpm;
  return a.tempo.anchors && a.tempo.anchors.length >= 2 ? anchoredClock(a.tempo.anchors, period) : constantClock(a.firstBeatTime, period);
}
function relation(a: number, b: number): string {
  const r = a / b;
  const near = (t: number, tol = 0.012) => Math.abs(Math.log(r / t)) <= Math.log(1 + tol);
  if (near(1)) return 'same';
  if (near(2)) return 'x2';
  if (near(0.5)) return 'x0.5';
  if (near(1.5)) return 'x1.5';
  if (near(2 / 3)) return 'x2/3';
  if (near(4 / 3)) return 'x4/3';
  if (near(0.75)) return 'x3/4';
  return `x${r.toFixed(3)}`;
}
/** Circular mean of fractional beat positions: offset in beats (-0.5, 0.5] and concentration 0..1. */
function circular(fracs: number[]): { offset: number; r: number } {
  let x = 0, y = 0;
  for (const f of fracs) { x += Math.cos(2 * Math.PI * f); y += Math.sin(2 * Math.PI * f); }
  const n = Math.max(1, fracs.length);
  return { offset: Math.atan2(y / n, x / n) / (2 * Math.PI), r: Math.hypot(x / n, y / n) };
}
const pad = (s: unknown, n: number) => String(s).padEnd(n);
const rpad = (s: unknown, n: number) => String(s).padStart(n);

console.log([pad('track', 34), rpad('ours', 8), rpad('tag', 6), rpad('trk', 8), pad('rel', 5), rpad('trkΔms', 7), rpad('trkΔbt', 7), rpad('mm', 8), pad('rel', 5), rpad('mmΔms', 6), rpad('mmΔbt', 6), rpad('r', 5), pad('downbeat hist(our beat mod 4 at mm downbeats)', 30), rpad('dbc', 4), 'phrases'].join(' '));
const rows: Record<string, unknown>[] = [];
for (const t of lib) {
  if (only && !t.fileName.includes(only)) continue;
  const a = t.analysis;
  if (!a) { console.log(`${pad(t.fileName.slice(0, 34), 34)} no analysis`); continue; }
  const clock = clockOf(a);
  const period = 60 / a.bpm;
  const row: Record<string, unknown> = { name: t.fileName, bpm: a.bpm, tagBpm: t.tagBpm, dbc: a.downbeatConfidence };
  const cols = [pad(t.fileName.slice(0, 34), 34), rpad(a.bpm.toFixed(2), 8), rpad(t.tagBpm ?? '-', 6)];
  const trk = traktor[t.fileName];
  if (trk && trk.grid_ms.length) {
    const g = trk.grid_ms[0] / 1000;
    const b = clock.beatAt(g);
    const frac = b - Math.round(b);
    row.trk = { bpm: trk.bpm, rel: relation(a.bpm, trk.bpm), dMs: frac * period * 1000, dBeats: frac };
    cols.push(rpad(trk.bpm.toFixed(2), 8), pad(relation(a.bpm, trk.bpm), 5), rpad((frac * period * 1000).toFixed(0), 7), rpad(frac.toFixed(3), 7));
  } else cols.push(rpad('-', 8), pad('-', 5), rpad('-', 7), rpad('-', 7));
  const mmPath = join(refsDir, 'madmom', `${t.fileName}.json`);
  if (existsSync(mmPath)) {
    const mm = JSON.parse(readFileSync(mmPath, 'utf-8')) as { downbeat_track?: [number, number][]; beats?: number[]; error?: string };
    if (mm.downbeat_track && mm.downbeat_track.length > 8) {
      const times = mm.downbeat_track.map((r) => r[0]);
      const ivs = times.slice(1).map((x, i) => x - times[i]).sort((x, y) => x - y);
      const mmBpm = 60 / ivs[Math.floor(ivs.length / 2)];
      const fracs = times.map((x) => { const b = clock.beatAt(x); return b - Math.round(b); });
      const c = circular(fracs);
      const hist = [0, 0, 0, 0];
      for (const [x, pos] of mm.downbeat_track) if (pos === 1) { const b = Math.round(clock.beatAt(x)); hist[((b % 4) + 4) % 4]++; }
      const total = hist.reduce((s, v) => s + v, 0);
      const share = Math.max(...hist) / Math.max(1, total);
      row.mm = { bpm: mmBpm, rel: relation(a.bpm, mmBpm), dMs: c.offset * period * 1000, dBeats: c.offset, r: c.r, hist, share };
      cols.push(rpad(mmBpm.toFixed(2), 8), pad(relation(a.bpm, mmBpm), 5), rpad((c.offset * period * 1000).toFixed(0), 6), rpad(c.offset.toFixed(3), 6), rpad(c.r.toFixed(2), 5), pad(`${hist.join('/')} ${(share * 100).toFixed(0)}%`, 30));
    } else cols.push(rpad(mm.error ? 'ERR' : '-', 8), pad('', 5), rpad('', 6), rpad('', 6), rpad('', 5), pad('', 30));
  } else cols.push(rpad('…', 8), pad('', 5), rpad('', 6), rpad('', 6), rpad('', 5), pad('', 30));
  cols.push(rpad(a.downbeatConfidence.toFixed(2), 4), a.phrases.map((p) => `${p.label.slice(0, 2)}${p.bars}`).join(' '));
  console.log(cols.join(' '));
  rows.push(row);
}
if (process.argv.includes('--json')) require('fs').writeFileSync(join(refsDir, 'audit.json'), JSON.stringify(rows, null, 1));
