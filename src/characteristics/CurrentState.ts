import {
  CharacteristicGetHandler,
  CharacteristicValue,
  Nullable,
} from 'homebridge';

import { AccessoryThisType } from '../VeSyncAccessory';

/**
 * CurrentState characteristic handler for the Humidifier service.
 * Indicates whether the humidifier is currently humidifying or idle.
 *
 * Returns:
 * - INACTIVE: Device is off
 * - IDLE: Target reached, or in Manual mode
 * - HUMIDIFYING: Device is on and actively humidifying (in Auto/Humidity/Sleep mode)
 *
 * Note: Uses cached device state from background polling to avoid slow read warnings.
 */
const characteristic: {
  get: CharacteristicGetHandler;
} & AccessoryThisType = {
  /**
   * Gets the current humidifier state (IDLE or HUMIDIFYING).
   * Uses cached state to ensure fast response times.
   */
  get: async function (): Promise<Nullable<CharacteristicValue>> {
    // Use cached state - background polling keeps this fresh
    const { HUMIDIFYING, IDLE, INACTIVE } =
      this.platform.Characteristic.CurrentHumidifierDehumidifierState;

    if (!this.device.isOn) return INACTIVE;
    return this.device.isHumidifying ? HUMIDIFYING : IDLE;
  },
};

export default characteristic;
