import { useBasslines } from '@/store/useBasslines';

/** How far the basslines are split off the library's tracks; a click pauses it or goes on. */
export function BasslineStatus() {
  const progress = useBasslines();
  if (!progress) return null;
  const { done, total, paused, toggle } = progress;
  return (
    <button
      className="status-basslines"
      aria-pressed={!paused}
      title={
        'Splits the bassline off each track, once, so that Auto and Mix now can swap only the basslines and leave the kick running. ' +
        `The decks and the queue come first. Click to ${paused ? 'go on' : 'pause'}`
      }
      onClick={toggle}>
      {paused ? 'Basslines paused at' : 'Splitting basslines:'} {done} of {total}
    </button>
  );
}
