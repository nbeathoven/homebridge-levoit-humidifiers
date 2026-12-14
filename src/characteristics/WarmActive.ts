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
 * Warm Mist controls heat independently of the main power switch.
 * Only enable heat after verifying power. The device uses a level command
 * for both the switch and the slider, so paired off requests share a result.
 */
const characteristic: {
  get: CharacteristicGetHandler;
  set: CharacteristicSetHandler;
} & AccessoryThisType = {
  get: async function (): Promise<Nullable<CharacteristicValue>> {
    return this.device.isOn && this.device.warmEnabled;
  },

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
