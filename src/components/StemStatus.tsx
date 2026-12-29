import { useStems } from '@/store/useStems';

/** How many of the library's tracks are split into parts; a click pauses it or goes on. */
export function StemStatus() {
  const progress = useStems();
  if (!progress) return null;
  const { done, total, paused, toggle } = progress;
  return (
    <button
      className="status-stems"
      aria-pressed={!paused}
      title={
        'Splits each track into drums, bassline and the rest, once, so that Auto and Mix now can mix only the drums of two songs. ' +
        `The decks and the queue come first. Click to ${paused ? 'go on' : 'pause'}`
      }
      onClick={toggle}>
      {paused ? 'Splitting paused at' : 'Splitting tracks:'} {done} of {total}
    </button>
  );
}
