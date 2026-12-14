import { checked } from '../utils/write';
import {
  CharacteristicGetHandler,
  CharacteristicSetHandler,
  CharacteristicValue,
  Nullable,
} from 'homebridge';

import { AccessoryThisType } from '../VeSyncAccessory';
import { debounceSet } from '../utils/debounce';

/**
 * The light switch owns on and off. Ignore brightness events that would
 * turn a disabled light back on. RGB models reserve 39% as the off threshold.
 */
const characteristic: {
  get: CharacteristicGetHandler;
  set: CharacteristicSetHandler;
} & AccessoryThisType = {
  get: async function (): Promise<Nullable<CharacteristicValue>> {
    return this.device.brightnessLevel;
  },

  set: async function (value: CharacteristicValue) {
    const device = this.device;

    return debounceSet(
      device.uuid,
      'LightBrightness',
      value,
      async (finalValue) => {
        let brightness = Math.max(0, Math.min(100, finalValue));

        // A queued brightness event can arrive after the switch turned off.
        // RGB lights may retain their brightness while disabled.
        if (!device.isLightOn || brightness === 0) return;

        if (device.deviceType.hasColorMode) {
          // HAP reserves 39% as the bottom of this slider. The hardware
          // accepts lit values starting at 40%.
          brightness = Math.max(40, brightness);
          await checked(device.setLightStatus('on', brightness));
        } else {
          await checked(device.setBrightness(brightness));
        }

        this.updateAllCharacteristics();
      },
    );
  },
};

export default characteristic;
