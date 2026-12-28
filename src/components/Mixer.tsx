import { useMemo } from 'react';
import type { CrossfaderSettings, EqBand, FxSettings, FxType } from '@/types';
import { CROSSFADER_CURVES } from '@/audio/engine/crossfaderCurve';
import { filterKnobToCutoffs } from '@/audio/engine/curves';
import { FX_BEATS, FX_TYPES } from '@/audio/engine/fx';
import { getMeter, type MeterTarget } from '@/audio/engine/liveGraph';
import { Knob } from './Knob';
import { Meter } from './Meter';

type DeckId = 'A' | 'B';

export interface ChannelControls {
  eq: Record<EqBand, number>;
  filter: number;
  volume: number;
  /** Gain knob, dB on top of the automatic trim. */
  trimDb: number;
  /** The automatic loudness trim in effect, dB (for the knob's tooltip). */
  autoTrimDb: number;
  fx: FxSettings;
}

/** Gain knob travel either side of 0 dB. */
const TRIM_RANGE_DB = 12;

const ROWS: { control: EqBand | 'filter' | 'gain'; label: string }[] = [
  { control: 'gain', label: 'GAIN' },
  { control: 'high', label: 'HI' },
  { control: 'mid', label: 'MID' },
  { control: 'low', label: 'LOW' },
  { control: 'filter', label: 'FLT' },
];

const DECK_COLOR: Record<DeckId, string> = { A: 'var(--deck-a)', B: 'var(--deck-b)' };

function eqTitle(label: string, knob: number): string {
  if (knob <= -1) return `${label}: kill`;
  const db = knob >= 0 ? 6 * knob : 40 * Math.log10(1 + knob);
  return `${label}: ${db >= 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

function filterTitle(knob: number): string {
  if (Math.abs(knob) < 0.005) return 'Filter: off';
  const { lowpassHz, highpassHz } = filterKnobToCutoffs(knob, 22050);
  return knob < 0 ? `Low-pass ${Math.round(lowpassHz)} Hz` : `High-pass ${Math.round(highpassHz)} Hz`;
}

const signed = (db: number) => `${db >= 0 ? '+' : ''}${db.toFixed(1)} dB`;

function gainTitle(trimDb: number, autoTrimDb: number): string {
  return `Gain ${signed(trimDb)} (auto trim ${signed(autoTrimDb)}, total ${signed(trimDb + autoTrimDb)})`;
}

/** A beat count as a division: 0.25 → "1/4". */
function formatBeats(beats: number): string {
  if (beats >= 1) return String(beats);
  const quarters = Math.round(beats * 4);
  return quarters === 2 ? '1/2' : `${quarters}/4`;
}

const FX_TITLES: Record<FxType, string> = {
  echo: 'Echo: repeats on the beat, post-fader (pull the fader down and the tail rings out)',
  flanger: 'Flanger: a sweep every N beats',
  phaser: 'Phaser: a sweep every N beats',
  reverb: 'Reverb',
};

/** Pad captions: short enough for a quarter of the channel's width. */
const FX_PAD_LABELS: Record<FxType, string> = { echo: 'ECHO', flanger: 'FLANG', phaser: 'PHASE', reverb: 'VERB' };

/** Where a double-click puts the dry/wet knob: both at −3 dB, the same as a fresh channel. */
const FX_AMOUNT_RESET = 0.5;

function amountReadout(amount: number): string {
  if (amount < 0.005) return 'DRY';
  if (amount > 0.995) return 'WET';
  return `${Math.round(amount * 100)}%`;
}

function meterFor(target: MeterTarget): AnalyserNode | null {
  try {
    return getMeter(target);
  } catch {
    return null;
  }
}

interface MixerProps {
  channelA: ChannelControls;
  channelB: ChannelControls;
  onEqChange: (deck: DeckId, band: EqBand, value: number) => void;
  onFilterChange: (deck: DeckId, value: number) => void;
  onVolumeChange: (deck: DeckId, volume: number) => void;
  crossfader: number;
  onCrossfaderChange: (value: number) => void;
  masterVolume: number;
  onMasterVolumeChange: (volume: number) => void;
  onTrimChange: (deck: DeckId, trimDb: number) => void;
  onFxChange: (deck: DeckId, fx: FxSettings) => void;
  crossfaderCurve: CrossfaderSettings;
  onCrossfaderCurveChange: (settings: CrossfaderSettings) => void;
  automixEnabled: boolean;
  isTransitioning: boolean;
  /** Auto has its next mix lined up but it can't be heard yet: Mix now brings it forward. */
  mixPending: boolean;
  canTriggerAutomix: boolean;
  onAutomixToggle: () => void;
  onTriggerAutomix: () => void;
}

export function Mixer({
  channelA,
  channelB,
  onEqChange,
  onFilterChange,
  onVolumeChange,
  crossfader,
  onCrossfaderChange,
  masterVolume,
  onMasterVolumeChange,
  onTrimChange,
  onFxChange,
  crossfaderCurve,
  onCrossfaderCurveChange,
  automixEnabled,
  isTransitioning,
  mixPending,
  canTriggerAutomix,
  onAutomixToggle,
  onTriggerAutomix,
}: MixerProps) {
  const meters = useMemo(() => ({ A: meterFor('A'), B: meterFor('B'), master: meterFor('master') }), []);
  const channels: Record<DeckId, ChannelControls> = { A: channelA, B: channelB };

  const knob = (deck: DeckId, control: EqBand | 'filter' | 'gain', label: string) => {
    const channel = channels[deck];
    if (control === 'gain') {
      return (
        <Knob
          value={channel.trimDb}
          min={-TRIM_RANGE_DB}
          max={TRIM_RANGE_DB}
          centre={0}
          label=""
          title={`${gainTitle(channel.trimDb, channel.autoTrimDb)} (double-click to reset)`}
          color={DECK_COLOR[deck]}
          onChange={(value) => onTrimChange(deck, value)}
        />
      );
    }
    if (control === 'filter') {
      return (
        <Knob
          value={channel.filter}
          label=""
          title={`${filterTitle(channel.filter)} (double-click to reset)`}
          color={DECK_COLOR[deck]}
          onChange={(value) => onFilterChange(deck, value)}
        />
      );
    }
    return (
      <Knob
        value={channel.eq[control]}
        label=""
        title={`${eqTitle(label, channel.eq[control])} (double-click to reset)`}
        color={DECK_COLOR[deck]}
        killed={channel.eq[control] <= -1}
        onChange={(value) => onEqChange(deck, control, value)}
      />
    );
  };

  // One pad per effect: a click engages it (or swaps the running one), a click on the lit pad
  // turns it off. The tail of an echo or reverb rings out either way.
  const fxPads = (deck: DeckId) => {
    const { fx } = channels[deck];
    return (
      <div className={`fx-pads fx-${deck.toLowerCase()}`} role="group" aria-label={`Deck ${deck} effect`}>
        {FX_TYPES.map(({ type }) => {
          const on = fx.type === type;
          return (
            <button
              key={type}
              className={`fx-pad ${on ? 'on' : ''}`}
              aria-pressed={on}
              title={`${FX_TITLES[type]} (${on ? 'click to turn off' : 'click to turn on'})`}
              onClick={() => onFxChange(deck, { ...fx, type: on ? null : type })}>
              {FX_PAD_LABELS[type]}
            </button>
          );
        })}
      </div>
    );
  };

  // Beat length, set before or while the effect runs; reverb has none.
  const beatStepper = (deck: DeckId) => {
    const { fx } = channels[deck];
    const synced = FX_TYPES.find((t) => t.type === fx.type)?.beatSynced ?? true;
    const index = FX_BEATS.indexOf(fx.beats);
    const step = (by: number) => {
      const next = FX_BEATS[index + by];
      if (next !== undefined) onFxChange(deck, { ...fx, beats: next });
    };
    const what = fx.type === 'echo' ? 'Echo time' : fx.type ? 'Sweep length' : 'Effect length';
    return (
      <div className={`fx-beats ${fx.type ? 'live' : ''} ${synced ? '' : 'none'} fx-${deck.toLowerCase()}`}>
        <button className="fx-step" aria-label={`Deck ${deck}: shorter`} disabled={!synced || index <= 0} onClick={() => step(-1)}>
          ‹
        </button>
        <span className="fx-beats-value" title={synced ? `${what}: ${formatBeats(fx.beats)} beat${fx.beats > 1 ? 's' : ''}` : 'Reverb is not timed to the beat'}>
          {synced ? formatBeats(fx.beats) : '—'}
        </span>
        <button
          className="fx-step"
          aria-label={`Deck ${deck}: longer`}
          disabled={!synced || index >= FX_BEATS.length - 1}
          onClick={() => step(1)}>
          ›
        </button>
      </div>
    );
  };

  // Dry/wet, adjustable while off too: with no effect the track passes unchanged.
  const amountKnob = (deck: DeckId) => {
    const { fx } = channels[deck];
    return (
      <div className={`fx-amount ${fx.type ? 'live' : ''} fx-${deck.toLowerCase()}`}>
        <Knob
          value={fx.amount}
          min={0}
          max={1}
          centre={0}
          resetTo={FX_AMOUNT_RESET}
          label={`Deck ${deck} dry/wet`}
          title={`Dry/wet ${Math.round(fx.amount * 100)}% wet (0 = dry only, 100 = effect only; double-click for 50%)`}
          color={DECK_COLOR[deck]}
          onChange={(value) => onFxChange(deck, { ...fx, amount: value })}
        />
        <span className="fx-amount-value">{amountReadout(fx.amount)}</span>
      </div>
    );
  };

  return (
    <div className="mixer">
      <div className="mixer-knobs">
        {ROWS.map(({ control, label }) => (
          <div className="mixer-row" key={control}>
            {knob('A', control, label)}
            <span className="mixer-row-label">{label}</span>
            {knob('B', control, label)}
          </div>
        ))}
      </div>

      <div className="mixer-fx">
        <div className="mixer-row">
          {fxPads('A')}
          <span className="mixer-row-label">FX</span>
          {fxPads('B')}
        </div>
        <div className="mixer-row">
          {beatStepper('A')}
          <span className="mixer-row-label">BEAT</span>
          {beatStepper('B')}
        </div>
        <div className="mixer-row">
          {amountKnob('A')}
          <span className="mixer-row-label">D/W</span>
          {amountKnob('B')}
        </div>
      </div>

      <div className="mixer-faders">
        {(['A', 'B'] as const).map((deck) => (
          <div className={`channel channel-${deck.toLowerCase()}`} key={deck}>
            <div className="channel-strip">
              <input
                type="range"
                className="channel-fader"
                min="0"
                max="100"
                value={Math.round(channels[deck].volume * 100)}
                title={`Channel ${deck} fader: ${Math.round(channels[deck].volume * 100)}%`}
                onChange={(e) => onVolumeChange(deck, Number(e.target.value) / 100)}
              />
              <Meter analyser={meters[deck]} className="channel-meter" />
            </div>
            <span className="channel-name">{deck}</span>
          </div>
        ))}
        <div className="master-meter">
          <Meter analyser={meters.master} className="master-meter-canvas" />
          <span className="channel-name master-name">MST</span>
        </div>
      </div>

      <div className="crossfader">
        <span className="xf-label xf-a">A</span>
        <input
          type="range"
          className="crossfader-slider"
          min="-100"
          max="100"
          value={Math.round(crossfader * 100)}
          title="Crossfader (double-click to centre)"
          onChange={(e) => onCrossfaderChange(Number(e.target.value) / 100)}
          onDoubleClick={() => onCrossfaderChange(0)}
        />
        <span className="xf-label xf-b">B</span>
      </div>
      <div className="xf-curve">
        {CROSSFADER_CURVES.map(({ curve, label }) => (
          <button
            key={curve}
            className={`xf-btn ${crossfaderCurve.curve === curve ? 'active' : ''}`}
            onClick={() => onCrossfaderCurveChange({ ...crossfaderCurve, curve })}
            title={
              curve === 'smooth'
                ? 'Smooth: both decks full in the centre, a gentle fade to either side (blends)'
                : curve === 'sharp'
                  ? 'Sharp: the far deck stays full until the last stretch of travel (cuts, scratching)'
                  : 'Linear: a straight fade from the centre'
            }>
            {label.toUpperCase()}
          </button>
        ))}
        <button
          className={`xf-btn ${crossfaderCurve.reverse ? 'active' : ''}`}
          onClick={() => onCrossfaderCurveChange({ ...crossfaderCurve, reverse: !crossfaderCurve.reverse })}
          title="Reverse (hamster): left is deck B, right is deck A">
          REV
        </button>
      </div>

      <div className="mixer-auto">
        <button
          className={`btn-auto ${automixEnabled ? 'active' : ''}`}
          onClick={onAutomixToggle}
          title="Auto DJ: plays the set hands-off, cueing and mixing in the next track">
          AUTO
        </button>
        <button
          className={`btn-mixnow ${isTransitioning && !mixPending ? 'busy' : ''}`}
          onClick={onTriggerAutomix}
          disabled={!canTriggerAutomix || (isTransitioning && !mixPending)}
          title="Mix into the other deck at the next phrase line. Close to its end, the playing track goes back a phrase or two to make room for the blend">
          {isTransitioning && !mixPending ? 'MIXING' : 'MIX NOW'}
        </button>
      </div>

      <div className="master">
        <span className="master-label">MASTER</span>
        <input
          type="range"
          className="master-slider"
          min="0"
          max="100"
          value={Math.round(masterVolume * 100)}
          onChange={(e) => onMasterVolumeChange(Number(e.target.value) / 100)}
        />
        <span className="master-value">{Math.round(masterVolume * 100)}</span>
      </div>
    </div>
  );
}
