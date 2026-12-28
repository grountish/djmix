/** The queue with `id` right before `before`, or last when that is null; it may be in there already. */
export function placeInQueue(queue: string[], id: string, before: string | null): string[] {
  if (id === before) return queue;
  const rest = queue.filter((other) => other !== id);
  const found = before === null ? -1 : rest.indexOf(before);
  const at = found < 0 ? rest.length : found;
  const placed = [...rest.slice(0, at), id, ...rest.slice(at)];
  return placed.length === queue.length && placed.every((other, i) => other === queue[i]) ? queue : placed;
}

const PINNED_KEY = 'djmix.queuePinned';

/** Whether the queue stands beside the track list; remembered between sessions. */
export function loadQueuePinned(): boolean {
  try {
    return globalThis.localStorage?.getItem(PINNED_KEY) === 'true';
  } catch {
    return false;
  }
}

export function saveQueuePinned(pinned: boolean): void {
  try {
    globalThis.localStorage?.setItem(PINNED_KEY, String(pinned));
  } catch {
    // No storage: the choice lasts for the session.
  }
}
