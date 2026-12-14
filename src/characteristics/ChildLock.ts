import { checked, ordered } from '../utils/write';
import {
  CharacteristicGetHandler,
  CharacteristicSetHandler,
  CharacteristicValue,
  Nullable,
} from 'homebridge';

import { AccessoryThisType } from '../VeSyncAccessory';

/**
 * Child lock affects the physical controls. The setting persists across
 * power cycles and remains accessible to HomeKit while the device is off.
 */
const characteristic: {
  get: CharacteristicGetHandler;
  set: CharacteristicSetHandler;
} & AccessoryThisType = {
  get: async function (): Promise<Nullable<CharacteristicValue>> {
    return this.device.childLock
      ? this.platform.Characteristic.LockPhysicalControls.CONTROL_LOCK_ENABLED
      : this.platform.Characteristic.LockPhysicalControls.CONTROL_LOCK_DISABLED;
  },

  set: async function (value: CharacteristicValue) {
    return ordered(this.device.uuid, async () => {
      const locked =
        value ===
        this.platform.Characteristic.LockPhysicalControls.CONTROL_LOCK_ENABLED;
      await checked(this.device.changeChildLock(locked));
      this.updateAllCharacteristics();
    });
  },
};

export default characteristic;
