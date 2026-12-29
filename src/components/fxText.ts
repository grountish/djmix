import type { FxInfo, FxType } from '@/audio/engine/fx';

/** An effect's length as its knob shows it ("1/2", "1 bar", "2.5 s"), or in full for a tooltip. */
export function lengthText({ unit }: Pick<FxInfo, 'unit'>, length: number, full = false): string {
  if (unit === 'seconds') return full ? `${length} seconds` : `${length} s`;
  const bars = length / 4;
  if (bars >= 1) return full ? `${bars} bar${bars === 1 ? '' : 's'}` : `${bars} bar`;
  const eighths = Math.round(length * 8);
  const text = length >= 1 ? String(length) : eighths % 4 === 0 ? '1/2' : eighths % 2 === 0 ? `${eighths / 2}/4` : `${eighths}/8`;
  return full ? `${text} beat${length > 1 ? 's' : ''}` : text;
}

/** An effect's amount; the roll's only thins its slice out, so none of it is the whole sound. */
export function amountText(type: FxType, amount: number): string {
  if (type === 'roll' && amount < 0.01) return 'full';
  return `${Math.round(amount * 100)}%`;
}

/** The length `steps` along the effect's own list, stopping at its ends. */
export function stepLength({ lengths }: Pick<FxInfo, 'lengths'>, length: number, steps: number): number {
  const index = Math.max(0, lengths.indexOf(length));
  return lengths[Math.min(lengths.length - 1, Math.max(0, index + steps))];
}

/** The length after this one, round to the shortest again. */
export function nextLength({ lengths }: Pick<FxInfo, 'lengths'>, length: number): number {
  return lengths[(lengths.indexOf(length) + 1) % lengths.length];
}
