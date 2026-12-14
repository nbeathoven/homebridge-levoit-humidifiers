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
 * Active characteristic handler for the Humidifier service.
 * Controls the power state of the humidifier (On/Off).
 *
 * Note: Uses cached device state from background polling to avoid slow read warnings.
 * The device state is kept fresh by periodic polling in VeSyncAccessory.
 */
const characteristic: {
  get: CharacteristicGetHandler;
  set: CharacteristicSetHandler;
} & AccessoryThisType = {
  /**
   * Gets the current power state of the humidifier.
   * Returns true if the device is on, false if off.
   * Uses cached state to ensure fast response times.
   */
  get: async function (): Promise<Nullable<CharacteristicValue>> {
    // Use cached state - background polling keeps this fresh
    return this.device.isOn;
  },

  /**
   * Sets the power state of the humidifier.
   * Only sends command if the state is actually changing to avoid unnecessary API calls.
   * Immediately updates all HomeKit characteristics to reflect the new state.
   */
  set: async function (value: CharacteristicValue) {
    const on = Boolean(value);
    const action = ordered(this.device.uuid, async () => {
      if (on !== this.device.isOn || !this.device.fresh('power')) {
        await checked(this.device.setPower(on));
      }
      this.updateAllCharacteristics();
    });
    if (!on)
      settlePending(
        this.device.uuid,
        ['MistLevel', 'WarmMistLevel', 'TargetHumidity'],
        action,
      );
    return action;
  },
};

export default characteristic;
