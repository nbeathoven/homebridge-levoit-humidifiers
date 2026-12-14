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
 * The humidifier and Mist fan share a power switch. A stale or offline
 * reading cannot suppress a new command. An explicit off also completes
 * pending slider writes with the same result as the power request.
 */
const characteristic: {
  get: CharacteristicGetHandler;
  set: CharacteristicSetHandler;
} & AccessoryThisType = {
  get: async function (): Promise<Nullable<CharacteristicValue>> {
    return this.device.isOn;
  },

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
