import { cancelPending } from '../utils/debounce';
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
 * - Turning on from off state sets to highest level (device limitation - VeSync doesn't have separate on/off)
 * - This may appear like a bug (turning on sets to highest instead of lowest), but it's a VeSync API limitation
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
    if (!value) cancelPending(this.device.uuid, ['WarmMistLevel']);
    return ordered(this.device.uuid, async () => {
      const boolValue = value == 1;

      if (!boolValue) {
        // Turning off: set warm mist level to 0
        await checked(this.device.changeWarmMistLevel(0));
        this.updateAllCharacteristics();
      } else if (!this.device.warmEnabled) {
        // Resume the previous level when available. A companion slider write
        // selects the final level without first requesting maximum heat.
        await checked(
          this.device.changeWarmMistLevel(this.device.warmLevel || 1),
        );
        this.updateAllCharacteristics();
      }
    });
  },
};

export default characteristic;
