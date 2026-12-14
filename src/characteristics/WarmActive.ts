import { settlePending } from '../utils/debounce';
import { checked, ordered } from '../utils/write';
import {
  CharacteristicGetHandler,
  CharacteristicSetHandler,
  CharacteristicValue,
  Nullable,
} from 'homebridge';

import { AccessoryThisType } from '../VeSyncAccessory';

/**
 * WarmActive characteristic handler for the Warm Mist service.
 * Controls whether warm mist is enabled (on/off).
 *
 * Behavior:
 * - Turning off sets warm mist level to 0
 *
 * Note: Uses cached device state from background polling to avoid slow read warnings.
 */
const characteristic: {
  get: CharacteristicGetHandler;
  set: CharacteristicSetHandler;
} & AccessoryThisType = {
  /**
   * Gets whether warm mist is currently enabled.
   * Returns true only if device is on AND warm mist is enabled.
   * Uses cached state to ensure fast response times.
   */
  get: async function (): Promise<Nullable<CharacteristicValue>> {
    // Use cached state - background polling keeps this fresh
    return this.device.isOn && this.device.warmEnabled;
  },

  /**
   * Sets warm mist on/off state.
   * - Off: Sets warm mist level to 0
   * - On: Resumes previous level or starts at the lowest level
   */
  set: async function (value: CharacteristicValue) {
    const on = Boolean(value);
    const action = ordered(this.device.uuid, async () => {
      if (on && !(await this.device.canEnableHeat())) return;
      if (!this.device.fresh('warm') || this.device.warmEnabled !== on) {
        await checked(
          this.device.changeWarmMistLevel(on ? this.device.warmLevel || 1 : 0),
        );
      }
      this.updateAllCharacteristics();
    });
    if (!on) settlePending(this.device.uuid, ['WarmMistLevel'], action);
    return action;
  },
};

export default characteristic;
