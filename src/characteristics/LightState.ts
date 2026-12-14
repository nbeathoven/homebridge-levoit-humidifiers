import { checked, ordered } from '../utils/write';
import {
  CharacteristicGetHandler,
  CharacteristicSetHandler,
  CharacteristicValue,
  Nullable,
} from 'homebridge';

import { AccessoryThisType } from '../VeSyncAccessory';

/**
 * RGB devices expose a separate action and retain a brightness setting.
 * Brightness-only models use zero to turn the light off. Start at 50% when
 * the user enables the light and let a companion slider write refine it.
 */
const characteristic: {
  get: CharacteristicGetHandler;
  set: CharacteristicSetHandler;
} & AccessoryThisType = {
  get: async function (): Promise<Nullable<CharacteristicValue>> {
    return this.device.isLightOn;
  },

  set: async function (value: CharacteristicValue) {
    return ordered(this.device.uuid, async () => {
      // HAP can supply either a boolean or a numeric switch value.
      const enabled = Boolean(value);
      if (this.device.isLightOn === enabled) return;
      if (this.device.deviceType.hasColorMode) {
        await checked(this.device.setLightStatus(enabled ? 'on' : 'off', 50));
      } else {
        await checked(this.device.setBrightness(enabled ? 50 : 0));
      }
      this.updateAllCharacteristics();
    });
  },
};

export default characteristic;
