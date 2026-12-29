/** Degrees of travel between a knob's end stops. */
export const SWEEP = 270;

/** Point on a circle; 0° at the top, clockwise. */
export function pointAt(cx: number, cy: number, r: number, deg: number): [number, number] {
  const rad = (deg * Math.PI) / 180;
  return [cx + r * Math.sin(rad), cy - r * Math.cos(rad)];
}

/** An SVG path along the circle between two angles; empty when they are the same. */
export function arcPath(cx: number, cy: number, r: number, from: number, to: number): string {
  const [a, b] = from <= to ? [from, to] : [to, from];
  if (b - a < 0.01) return '';
  const at = (deg: number) => pointAt(cx, cy, r, deg).map((v) => v.toFixed(2)).join(' ');
  return `M ${at(a)} A ${r} ${r} 0 ${b - a > 180 ? 1 : 0} 1 ${at(b)}`;
}
