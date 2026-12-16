import { toLevel, toPercent } from '../utils/levels';
import { checked } from '../utils/write';
import {
  CharacteristicGetHandler,
  CharacteristicSetHandler,
  CharacteristicValue,
  Nullable,
} from 'homebridge';

import { AccessoryThisType } from '../VeSyncAccessory';
import { Mode } from '../api/VeSyncFan';
import { DevicePrefix, isLV600S } from '../api/deviceTypes';
import { debounceSet } from '../utils/debounce';

/**
 * HomeKit presents mist as fan speed. Zero stops the entire humidifier.
 * For positive values, power and mode changes must succeed before setting
 * the device level. On LV600S, choosing a level selects Manual control.
 */
const characteristic: {
  get: CharacteristicGetHandler;
  set: CharacteristicSetHandler;
} & AccessoryThisType = {
  get: async function (): Promise<Nullable<CharacteristicValue>> {
    if (!this.device.isOn) return 0;
    return toPercent(this.device.mistLevel, this.device.deviceType.mistLevels);
  },

  set: async function (value: CharacteristicValue) {
    const device = this.device;

    return debounceSet(device.uuid, 'MistLevel', value, async (finalValue) => {
      const level = toLevel(finalValue, device.deviceType.mistLevels);

      if (level === 0) {
        if (device.isOn || !device.fresh('power'))
          await checked(device.setPower(false));
        this.updateAllCharacteristics();
        return;
      }

      if (!device.isOn) await checked(device.setPower(true));
      // On LV600S the reported automatic output can already match the
      // requested level. Selecting that level still means taking control.
      const needsManual =
        isLV600S(device.model) ||
        ((!device.deviceType.hasWarmMode ||
          device.model.startsWith(DevicePrefix.O601S)) &&
          device.mode !== Mode.Manual);

      if (needsManual) {
        await checked(device.changeMode(Mode.Manual));
      }

      if (device.mistLevel !== level || !device.fresh('mist')) {
        await checked(device.changeMistLevel(level));
      }

      this.updateAllCharacteristics();
    });
  },
};

export default characteristic;
