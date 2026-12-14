import { checked, ordered } from '../utils/write';
import {
  CharacteristicGetHandler,
  CharacteristicSetHandler,
  CharacteristicValue,
  Nullable,
} from 'homebridge';

import { AccessoryThisType } from '../VeSyncAccessory';

/**
 * Auto Dry is a persistent preference on evaporative models. It can run
 * after shutoff, so the switch remains readable while power is off.
 */
const characteristic: {
  get: CharacteristicGetHandler;
  set: CharacteristicSetHandler;
} & AccessoryThisType = {
  get: async function (): Promise<Nullable<CharacteristicValue>> {
    return this.device.autoDrying;
  },

  set: async function (value: CharacteristicValue) {
    return ordered(this.device.uuid, async () => {
      await checked(this.device.changeAutoDrying(value as boolean));
      this.updateAllCharacteristics();
    });
  },
};

export default characteristic;
