import type { CharacteristicValue } from 'homebridge';
import { timing } from './timing';
import { ordered } from './write';

type Slider =
  'MistLevel' | 'WarmMistLevel' | 'TargetHumidity' | 'LightBrightness';

/**
 * A drag produces several HomeKit writes. Keep one timer per slider and
 * settle every caller with the outcome of the final device command.
 */
class SliderBatch {
  private timer?: NodeJS.Timeout;
  private readonly callers: Array<{
    resolve: () => void;
    reject: (reason: unknown) => void;
  }> = [];

  schedule(dispatch: () => Promise<void>): Promise<void> {
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => this.finish(dispatch()),
      timing.sliderQuietPeriod,
    );
    return new Promise<void>((resolve, reject) => {
      this.callers.push({ resolve, reject });
    });
  }

  finish(outcome: Promise<void>) {
    clearTimeout(this.timer);
    for (const { resolve, reject } of this.callers) {
      outcome.then(resolve, reject);
    }
  }
}

const batches = new Map<string, SliderBatch>();

/** Queue the settled value only after the user stops moving this slider. */
export function debounceSet(
  uuid: string,
  control: Slider,
  value: CharacteristicValue,
  callback: (value: number) => Promise<void>,
): Promise<void> {
  const key = uuid + ':' + control;
  const batch = batches.get(key) ?? new SliderBatch();
  batches.set(key, batch);
  return batch.schedule(() => {
    // A new drag during the network call must start a separate batch.
    batches.delete(key);
    return ordered(uuid, () => callback(Number(value)));
  });
}

/**
 * HomeKit can send speed zero and power off together. An explicit off also
 * overrides earlier positive values still waiting on the slider timer.
 * Share the power command's outcome so a successful off cannot produce
 * a spurious communication error on the companion characteristic.
 */
export function settlePending(
  uuid: string,
  controls: Slider[],
  outcome: Promise<void>,
) {
  for (const control of controls) {
    const key = uuid + ':' + control;
    const batch = batches.get(key);
    if (!batch) continue;
    batches.delete(key);
    batch.finish(outcome);
  }
}
