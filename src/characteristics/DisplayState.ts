import { checked, ordered } from '../utils/write';
import {
  CharacteristicGetHandler,
  CharacteristicSetHandler,
  CharacteristicValue,
  Nullable,
} from 'homebridge';

import { AccessoryThisType } from '../VeSyncAccessory';

/**
 * Hide the display switch's retained value while the unit is off.
 * All writes run in the same device queue as power changes.
 */
const characteristic: {
  get: CharacteristicGetHandler;
  set: CharacteristicSetHandler;
} & AccessoryThisType = {
  get: async function (): Promise<Nullable<CharacteristicValue>> {
    return this.device.isOn && this.device.displayOn;
  },

  set: async function (value: CharacteristicValue) {
    return ordered(this.device.uuid, async () => {
      const boolValue = value == 1;
      await checked(this.device.setDisplay(boolValue));
      this.updateAllCharacteristics();
    });
  },
};

export default characteristic;
