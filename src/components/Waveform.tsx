import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { BeatClock } from '@/audio/analysis/beatClock';
import type { LoopState, Phrase, PhraseLabel, SpectralWaveform } from '@/types';
import { waveColumn } from './waveColumns';

/** The next mix, in this track's bars, for drawing on its waveform. */
export interface MixMarks {
  role: 'outgoing' | 'incoming';
  /** Bar the overlap starts on (incoming track enters / this track enters). */
  startBar: number;
  /** 0 for a cut. */
  overlapBars: number;
  /** Bar of the bass swap. */
  swapBar: number;
  /**
   * The phrase repeated under the blend: the outgoing track's until it stops, the incoming
   * track's intro `plays` times before it plays on.
   */
  loop?: { startBar: number; bars: number; plays?: number };
  /** True while the mix is being played. */
  live: boolean;
}

interface WaveformProps {
  data: number[];
  spectralData?: SpectralWaveform;
  currentTime: number;
  duration: number;
  bpm?: number;
  /** Beat clock of the track (beat 0 = first downbeat); the grid follows it, drift included. */
  clock?: BeatClock;
  phrases?: Phrase[];
  cuePoint?: number | null;
  marks?: MixMarks | null;
  /** The manual loop. */
  loop?: LoopState | null;
  onSeek: (time: number) => void;
}

const PHRASE_COLORS: Record<PhraseLabel, string> = {
  intro: '#5ec8c8',
  build: '#e8c547',
  drop: '#ff7a3d',
  breakdown: '#a78bfa',
  outro: '#8a8f98',
};

// Spectrum colouring: lows red-orange, mids green, highs blue-white.
const LOW_RGB = [240, 96, 56];
const MID_RGB = [96, 206, 120];
const HIGH_RGB = [132, 180, 255];

function spectralColor(low: number, mid: number, high: number): string {
  const sum = low + mid + high;
  if (sum <= 0) return 'rgb(110,110,120)';
  const channel = (i: number) => Math.round((LOW_RGB[i] * low + MID_RGB[i] * mid + HIGH_RGB[i] * high) / sum);
  return `rgb(${channel(0)},${channel(1)},${channel(2)})`;
}

const WAVE_BG = '#0b0b0f';
const PLAYHEAD = '#ff5a3c';
const CUE = '#ffffff';
/** The next mix, on both decks, like the frame of a crop: no waveform, phrase or deck is a light neutral. */
const MIX_RGB = '240,228,200';
const MIX_INK = '#1a1710';
/** Behind the overview's waveform where the mix is. */
const MIX_DEEP = '#4a4232';
/** Width of the frame around the mix. */
const MIX_EDGE = 3;
const LOOP_RGB = '232,197,71';

/** Room the overview's strips keep above and below the mix block. */
const OVERVIEW_STRIPS = { top: 4, bottom: 3 };

/** Half the height of the overview's column at `px`: the loudest of the samples it stands for. */
function overviewHalf(data: number[], px: number, columns: number, centerY: number): number {
  const from = Math.floor((px / columns) * data.length);
  const to = Math.max(from + 1, Math.floor(((px + 1) / columns) * data.length));
  let amplitude = 0;
  for (let i = from; i < to; i++) amplitude = Math.max(amplitude, data[i] || 0);
  return amplitude * (centerY - 2) * 0.95;
}

/**
 * Draws the next mix over a waveform: a frame where the two tracks overlap, the entry and the bass
 * swap as lines, the looped phrase between dashed lines. Over the large waveform the overlap is
 * tinted and the lines are labelled; in the `overview`, a few pixels high, the waveform itself takes the mix's
 * colour (a tint is lost on it, a loud track fills the whole height). `x(time)` maps track time to a pixel and may return values outside [0, w].
 */
function drawMarks(
  ctx: CanvasRenderingContext2D,
  marks: MixMarks,
  clock: BeatClock,
  x: (time: number) => number,
  w: number,
  h: number,
  overview?: number[],
): void {
  const labels = !overview;
  const alpha = marks.live ? 1 : 0.7;
  const barX = (bar: number) => x(clock.timeOf(bar * 4));
  const loopEnd = marks.loop ? marks.loop.startBar + marks.loop.bars : Infinity;
  // The outgoing track repeats from its loop's end on, so its band (and swap) can't be drawn
  // past it; the incoming track plays on after its loop, and its marks are in its own bars.
  const drawnEnd = marks.role === 'outgoing' ? loopEnd : Infinity;
  const x0 = barX(marks.startBar);
  const endBar = marks.startBar + marks.overlapBars;
  const x1 = barX(Math.min(endBar, drawnEnd));
  const visible = (a: number, b: number) => b >= 0 && a <= w;
  ctx.save();
  if (marks.overlapBars > 0 && visible(x0, x1)) {
    const left = Math.max(0, x0);
    const right = Math.min(w, x1);
    if (overview) {
      const { top, bottom } = OVERVIEW_STRIPS;
      ctx.fillStyle = MIX_DEEP;
      ctx.fillRect(left, top, right - left, h - top - bottom);
      ctx.fillStyle = `rgb(${MIX_RGB})`;
      for (let px = Math.ceil(left); px < right; px++) {
        const half = Math.min(overviewHalf(overview, px, Math.floor(w), h / 2), h / 2 - top);
        ctx.fillRect(px, h / 2 - half, 1, half * 2);
      }
    } else {
      ctx.fillStyle = `rgba(${MIX_RGB},${0.24 * alpha})`;
      ctx.fillRect(left, 0, right - left, h);
      // Solid along both edges: visible however dense the waveform under it is.
      ctx.fillStyle = `rgb(${MIX_RGB})`;
      ctx.fillRect(left, 0, right - left, MIX_EDGE);
      ctx.fillRect(left, h - MIX_EDGE, right - left, MIX_EDGE);
    }
    // The entry line closes the frame on the left; a loop's end isn't the end of the mix.
    if (endBar <= drawnEnd && x1 <= w) ctx.fillRect(Math.floor(x1) - MIX_EDGE, 0, MIX_EDGE, h);
  }
  if (marks.loop) {
    const lx0 = barX(marks.loop.startBar);
    const lx1 = barX(loopEnd);
    if (visible(lx0, lx1)) {
      ctx.strokeStyle = `rgba(${LOOP_RGB},${0.9 * alpha})`;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      for (const lx of [lx0, lx1]) {
        if (lx < 0 || lx > w) continue;
        ctx.beginPath();
        ctx.moveTo(Math.floor(lx) + 0.5, 0);
        ctx.lineTo(Math.floor(lx) + 0.5, h);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      if (labels && lx0 >= 0 && lx0 <= w) {
        ctx.fillStyle = `rgba(${LOOP_RGB},${alpha})`;
        // A line above the entry and swap labels: an intro loop usually starts on the entry.
        ctx.fillText(marks.loop.plays ? `LOOP ${marks.loop.plays}×` : 'LOOP', lx0 + 4, h - 30);
      }
    }
  }
  const line = (px: number, label: string, dashed: boolean) => {
    if (px < 0 || px > w) return;
    ctx.strokeStyle = overview && dashed ? MIX_INK : `rgb(${MIX_RGB})`;
    ctx.lineWidth = dashed ? 1 : MIX_EDGE;
    ctx.setLineDash(dashed ? [4, 3] : []);
    ctx.beginPath();
    ctx.moveTo(Math.floor(px) + 0.5, 0);
    ctx.lineTo(Math.floor(px) + 0.5, h);
    ctx.stroke();
    ctx.setLineDash([]);
    if (labels) {
      // A flag on the line, readable over any waveform.
      const width = ctx.measureText(label).width + 8;
      ctx.fillStyle = `rgb(${MIX_RGB})`;
      ctx.fillRect(px, h - 18, width, 14);
      ctx.fillStyle = MIX_INK;
      ctx.fillText(label, px + 4, h - 15);
    }
  };
  const entry = marks.overlapBars === 0 ? 'CUT' : marks.role === 'incoming' ? 'IN' : 'MIX';
  line(x0, entry, false);
  if (marks.overlapBars > 0 && marks.swapBar < drawnEnd) line(barX(marks.swapBar), 'SWAP', true);
  ctx.restore();
}

/** The manual loop: a band with solid edges while it wraps, dashed while it is kept. */
function drawLoop(ctx: CanvasRenderingContext2D, loop: LoopState, x: (time: number) => number, w: number, h: number): void {
  const x0 = x(loop.start);
  const x1 = x(loop.end);
  if (x1 < 0 || x0 > w) return;
  const alpha = loop.active ? 1 : 0.55;
  ctx.save();
  const left = Math.max(0, x0);
  const right = Math.min(w, x1);
  ctx.fillStyle = `rgba(${LOOP_RGB},${0.16 * alpha})`;
  ctx.fillRect(left, 0, right - left, h);
  if (loop.active) {
    ctx.fillStyle = `rgba(${LOOP_RGB},0.9)`;
    ctx.fillRect(left, h - 3, right - left, 3);
  }
  ctx.strokeStyle = `rgba(${LOOP_RGB},${0.95 * alpha})`;
  ctx.lineWidth = loop.active ? 1.5 : 1;
  ctx.setLineDash(loop.active ? [] : [3, 3]);
  for (const lx of [x0, x1]) {
    if (lx < 0 || lx > w) continue;
    ctx.beginPath();
    ctx.moveTo(Math.floor(lx) + 0.5, 0);
    ctx.lineTo(Math.floor(lx) + 0.5, h);
    ctx.stroke();
  }
  ctx.restore();
}

// Zoom levels in bars (4 beats per bar)
const ZOOM_LEVELS = [2, 4, 8, 16, 32];
const DEFAULT_ZOOM_INDEX = 2;

/** Width-aware re-rendering: canvases redraw when their box changes size. */
function useElementWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

export function Waveform({
  data,
  spectralData,
  currentTime,
  duration,
  bpm,
  clock,
  phrases,
  cuePoint,
  marks,
  loop,
  onSeek,
}: WaveformProps) {
  const [zoomIndex, setZoomIndex] = useState(DEFAULT_ZOOM_INDEX);
  const [wrapperRef, width] = useElementWidth<HTMLDivElement>();
  const mainCanvasRef = useRef<HTMLCanvasElement>(null);
  const overviewCanvasRef = useRef<HTMLCanvasElement>(null);
  const rafRef = useRef<number>(0);

  const zoomBars = ZOOM_LEVELS[zoomIndex];
  const zoomSeconds = bpm && bpm > 0 ? (zoomBars * 4 * 60) / bpm : 16;

  // The visible window keeps the playhead centred.
  const windowDuration = Math.min(zoomSeconds, duration || zoomSeconds);
  const windowStart = Math.max(0, Math.min(Math.max(0, duration - windowDuration), currentTime - windowDuration / 2));

  const overviewPlayhead = duration > 0 ? currentTime / duration : 0;
  const viewportStart = duration > 0 ? windowStart / duration : 0;
  const viewportWidth = duration > 0 ? windowDuration / duration : 1;

  // Main zoomed waveform
  useEffect(() => {
    const canvas = mainCanvasRef.current;
    if (!canvas || data.length === 0) return;

    const draw = () => {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const rect = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      if (rect.width === 0 || rect.height === 0) return;
      if (canvas.width !== Math.round(rect.width * dpr) || canvas.height !== Math.round(rect.height * dpr)) {
        canvas.width = Math.round(rect.width * dpr);
        canvas.height = Math.round(rect.height * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.imageSmoothingEnabled = false;

      const w = rect.width;
      const h = rect.height;
      const centerY = h / 2;
      ctx.fillStyle = WAVE_BG;
      ctx.fillRect(0, 0, w, h);

      // The view moves in whole pixels, and the waveform's columns sit on a fixed grid of track
      // time (see waveColumn): scrolling slides the same columns along, with the beat grid and
      // marks drawn from the same origin, instead of resampling the waveform every frame.
      const pxPerSecond = w / windowDuration;
      const offset = Math.round(windowStart * pxPerSecond);
      const viewStart = offset / pxPerSecond;
      const viewEnd = viewStart + windowDuration;
      const xOf = (time: number) => (time - viewStart) * pxPerSecond;

      // Beat grid behind the waveform.
      if (clock && bpm && bpm > 0) {
        let beat = Math.ceil(clock.beatAt(viewStart));
        let time = clock.timeOf(beat);
        let guard = 0;
        while (time <= viewEnd && guard++ < 4096) {
          const x = Math.floor(xOf(time)) + 0.5;
          const downbeat = ((beat % 4) + 4) % 4 === 0;
          ctx.strokeStyle = downbeat ? 'rgba(255,255,255,0.28)' : 'rgba(255,255,255,0.09)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x, downbeat ? 0 : h * 0.15);
          ctx.lineTo(x, downbeat ? h : h * 0.85);
          ctx.stroke();
          beat++;
          time = clock.timeOf(beat);
        }
      }

      // Waveform: one line per pixel.
      const useSpectral = !!spectralData && spectralData.low.length > 0;
      if (duration > 0) {
        const columns = Math.floor(w);
        for (let px = 0; px < columns; px++) {
          const { amplitude, bin } = waveColumn(data, duration, pxPerSecond, offset + px);
          const half = amplitude * centerY * 0.9;
          if (half < 0.5) continue;
          ctx.fillStyle = useSpectral
            ? spectralColor(spectralData!.low[bin] || 0, spectralData!.mid?.[bin] || 0, spectralData!.high[bin] || 0)
            : '#8ab4ff';
          ctx.fillRect(px, centerY - half, 1, half * 2);
        }
      }

      // Phrase starts, labelled.
      if (clock) {
        ctx.font = '600 9px -apple-system, "Segoe UI", sans-serif';
        ctx.textBaseline = 'top';
        for (const phrase of phrases ?? []) {
          const time = clock.timeOf(phrase.startBar * 4);
          if (time < viewStart || time > viewEnd) continue;
          const x = Math.floor(xOf(time)) + 0.5;
          ctx.strokeStyle = PHRASE_COLORS[phrase.label];
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(x, 0);
          ctx.lineTo(x, h);
          ctx.stroke();
          ctx.fillStyle = PHRASE_COLORS[phrase.label];
          ctx.fillText(phrase.label.toUpperCase(), x + 4, 3);
        }
      }

      // The next mix.
      if (marks && clock) {
        ctx.font = '700 9px -apple-system, "Segoe UI", sans-serif';
        ctx.textBaseline = 'top';
        drawMarks(ctx, marks, clock, xOf, w, h);
      }

      if (loop) drawLoop(ctx, loop, xOf, w, h);

      // Cue point.
      if (cuePoint !== null && cuePoint !== undefined && cuePoint >= viewStart && cuePoint <= viewEnd) {
        const x = Math.floor(xOf(cuePoint)) + 0.5;
        ctx.strokeStyle = CUE;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
        ctx.fillStyle = CUE;
        ctx.beginPath();
        ctx.moveTo(x - 5, h);
        ctx.lineTo(x + 5, h);
        ctx.lineTo(x, h - 6);
        ctx.closePath();
        ctx.fill();
      }

      // Playhead, fixed at the centre (off the unrounded view, so it never wobbles a pixel).
      const playheadX = Math.floor(((currentTime - windowStart) / windowDuration) * w) + 0.5;
      ctx.strokeStyle = PLAYHEAD;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(playheadX, 0);
      ctx.lineTo(playheadX, h);
      ctx.stroke();
      ctx.fillStyle = PLAYHEAD;
      ctx.beginPath();
      ctx.moveTo(playheadX - 5, 0);
      ctx.lineTo(playheadX + 5, 0);
      ctx.lineTo(playheadX, 6);
      ctx.closePath();
      ctx.fill();
    };

    rafRef.current = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(rafRef.current);
  }, [data, spectralData, currentTime, duration, windowStart, windowDuration, bpm, clock, phrases, cuePoint, marks, loop, width]);

  // Overview: the whole track pre-rendered once, then composited with the viewport and playhead.
  const cachedOverviewRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = overviewCanvasRef.current;
    if (!canvas || data.length === 0) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const dpr = window.devicePixelRatio || 1;
    const offscreen = document.createElement('canvas');
    offscreen.width = Math.round(rect.width * dpr);
    offscreen.height = Math.round(rect.height * dpr);
    const ctx = offscreen.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.imageSmoothingEnabled = false;

    const w = rect.width;
    const h = rect.height;
    const centerY = h / 2;
    ctx.fillStyle = WAVE_BG;
    ctx.fillRect(0, 0, w, h);

    const useSpectral = !!spectralData && spectralData.low.length > 0;
    const columns = Math.floor(w);
    for (let px = 0; px < columns; px++) {
      const half = overviewHalf(data, px, columns, centerY);
      if (half < 0.3) continue;
      const from = Math.floor((px / columns) * data.length);
      ctx.fillStyle = useSpectral
        ? spectralColor(spectralData!.low[from] || 0, spectralData!.mid?.[from] || 0, spectralData!.high[from] || 0)
        : '#8ab4ff';
      ctx.fillRect(px, centerY - half, 1, half * 2);
    }

    // Phrase map along the bottom edge.
    if (clock && duration > 0) {
      (phrases ?? []).forEach((phrase, i, all) => {
        const start = clock.timeOf(phrase.startBar * 4);
        const end = i + 1 < all.length ? clock.timeOf(all[i + 1].startBar * 4) : duration;
        ctx.fillStyle = PHRASE_COLORS[phrase.label];
        ctx.fillRect((start / duration) * w, h - 3, Math.max(1, ((end - start) / duration) * w), 3);
      });
    }
    cachedOverviewRef.current = offscreen;
  }, [data, spectralData, phrases, clock, duration, width]);

  useEffect(() => {
    const canvas = overviewCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(rect.width * dpr) || canvas.height !== Math.round(rect.height * dpr)) {
      canvas.width = Math.round(rect.width * dpr);
      canvas.height = Math.round(rect.height * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const w = rect.width;
    const h = rect.height;

    const cached = cachedOverviewRef.current;
    if (cached) {
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(cached, 0, 0, cached.width, cached.height, 0, 0, w, h);
    } else {
      ctx.fillStyle = WAVE_BG;
      ctx.fillRect(0, 0, w, h);
    }

    // Viewport box
    ctx.fillStyle = 'rgba(255,255,255,0.08)';
    ctx.fillRect(viewportStart * w, 0, viewportWidth * w, h);
    ctx.strokeStyle = 'rgba(255,255,255,0.35)';
    ctx.lineWidth = 1;
    ctx.strokeRect(Math.floor(viewportStart * w) + 0.5, 0.5, Math.max(2, viewportWidth * w) - 1, h - 1);

    if (marks && clock && duration > 0) drawMarks(ctx, marks, clock, (time) => (time / duration) * w, w, h, data);
    if (loop && duration > 0) drawLoop(ctx, loop, (time) => (time / duration) * w, w, h);

    if (cuePoint !== null && cuePoint !== undefined && duration > 0) {
      const x = Math.floor((cuePoint / duration) * w) + 0.5;
      ctx.strokeStyle = CUE;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }

    const playheadX = Math.floor(overviewPlayhead * w) + 0.5;
    ctx.strokeStyle = PLAYHEAD;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(playheadX, 0);
    ctx.lineTo(playheadX, h);
    ctx.stroke();
  }, [overviewPlayhead, viewportStart, viewportWidth, cuePoint, marks, loop, duration, width, data, spectralData, phrases, clock]);

  const handleOverviewClick = useCallback(
    (e: React.MouseEvent<HTMLCanvasElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      onSeek(((e.clientX - rect.left) / rect.width) * duration);
    },
    [duration, onSeek],
  );

  const handleMainClick = useCallback(
    (e: React.MouseEvent<HTMLCanvasElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const time = windowStart + ((e.clientX - rect.left) / rect.width) * windowDuration;
      onSeek(Math.max(0, Math.min(duration, time)));
    },
    [windowStart, windowDuration, duration, onSeek],
  );

  return (
    <div className="wave" ref={wrapperRef}>
      <canvas ref={overviewCanvasRef} className="wave-overview" onClick={handleOverviewClick} />
      <canvas ref={mainCanvasRef} className="wave-main" onClick={handleMainClick} />
      <div className="wave-zoom">
        {ZOOM_LEVELS.map((level, idx) => (
          <button
            key={level}
            className={`zoom-btn ${idx === zoomIndex ? 'active' : ''}`}
            title={`${level} bars across`}
            onClick={() => setZoomIndex(idx)}>
            {level}
          </button>
        ))}
      </div>
    </div>
  );
}

/** The empty deck; the hint makes way for the loading indicator. */
export function EmptyWaveform({ hint = true }: { hint?: boolean }) {
  return (
    <div className="wave">
      <div className="wave-overview wave-empty" />
      <div className="wave-main wave-empty wave-empty-main">
        {hint && <span>Drop a track here, or double-click one in the browser</span>}
      </div>
    </div>
  );
}
