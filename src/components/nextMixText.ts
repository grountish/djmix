/**
 * The top bar's short form of Auto's status: when the next track comes in, or what is being mixed
 * in. The plan's details (bars, bass swap, keys, warnings) stay in the full status, which the bar
 * shows on hover. Anything else, an error say, is shown as it is.
 */
export function shortStatus(status: string, incomingName: string | null): string {
  const countdown = /^Mixing in (\d+:\d\d) → /.exec(status);
  if (countdown) return `Next track in ${countdown[1]}`;
  if (status.startsWith('Mixing soon → ')) return 'Next track coming in';
  if (status.startsWith('Mixing → ') && incomingName) return `Mixing → ${incomingName}`;
  return status;
}
