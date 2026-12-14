import { toLevel, toPercent } from '../utils/levels';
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
 * Zero disables heat without stopping cool mist. A positive level can
 * only be sent while main power is confirmed. Both the heat switch and
 * the selected level must match before a write can be skipped.
 */
const characteristic: {
  get: CharacteristicGetHandler;
  set: CharacteristicSetHandler;
} & AccessoryThisType = {
  get: async function (): Promise<Nullable<CharacteristicValue>> {
    if (!this.device.isOn || !this.device.warmEnabled) return 0;
    return toPercent(
      this.device.warmLevel,
      this.device.deviceType.warmMistLevels ?? 0,
    );
  },

  set: async function (value: CharacteristicValue) {
    const device = this.device;

    return debounceSet(
      device.uuid,
      'WarmMistLevel',
      value,
      async (finalValue) => {
        const level = toLevel(
          finalValue,
          device.deviceType.warmMistLevels ?? 0,
        );

        if (level > 0 && !(await device.canEnableHeat())) return;
        const enabled = level > 0;
        if (
          !device.fresh('warm') ||
          device.warmLevel !== level ||
          device.warmEnabled !== enabled
        ) {
          await checked(device.changeWarmMistLevel(level));
        }

        this.updateAllCharacteristics();
      },
    );
  },
};

export default characteristic;
