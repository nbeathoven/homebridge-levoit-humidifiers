import {
  CharacteristicGetHandler,
  CharacteristicValue,
  Nullable,
} from 'homebridge';

import type Platform from '../platform';
import type VeSyncFan from '../api/VeSyncFan';
import { AccessoryThisType } from '../VeSyncAccessory';

/**
 * HomeKit distinguishes inactive, idle and humidifying. Keep this read
 * consistent with the state pushed by the accessory after each refresh.
 */
export function currentState(device: VeSyncFan, platform: Platform) {
  const states = platform.Characteristic.CurrentHumidifierDehumidifierState;
  if (!device.isOn) return states.INACTIVE;
  return device.isHumidifying ? states.HUMIDIFYING : states.IDLE;
}

const characteristic: {
  get: CharacteristicGetHandler;
} & AccessoryThisType = {
  get: async function (): Promise<Nullable<CharacteristicValue>> {
    return currentState(this.device, this.platform);
  },
};

export default characteristic;
