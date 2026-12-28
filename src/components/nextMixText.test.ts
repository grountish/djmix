import { describe, expect, it } from 'vitest';
import { shortStatus } from './nextMixText';

const PLAN = '34-bar blend at bar 31, next track in from its bar 1, bass swap 10 bars in · 110.3 BPM · 12A→4A · ⚠ Keys clash (12A → 4A)';

describe('shortStatus', () => {
  it('counts down to the next track, without the plan', () => {
    expect(shortStatus(`Mixing in 1:23 → Ma quale idea · ${PLAN}`, 'Ma quale idea')).toBe('Next track in 1:23');
    expect(shortStatus(`Mixing in 12:05 → Ma quale idea · ${PLAN}`, null)).toBe('Next track in 12:05');
    expect(shortStatus(`Mixing soon → Ma quale idea · ${PLAN}`, 'Ma quale idea')).toBe('Next track coming in');
  });

  it('names the track while it is mixed in, whatever its title contains', () => {
    expect(shortStatus(`Mixing → A · B → C · ${PLAN}`, 'A · B → C')).toBe('Mixing → A · B → C');
  });

  it('leaves other messages alone', () => {
    for (const message of ['Mixed into Ma quale idea', 'Mix: both decks need an analysed track', 'Automix stopped: deck A was paused']) {
      expect(shortStatus(message, 'Ma quale idea')).toBe(message);
    }
  });
});
