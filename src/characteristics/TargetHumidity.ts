import { checked } from '../utils/write';
import {
  CharacteristicGetHandler,
  CharacteristicSetHandler,
  CharacteristicValue,
  Nullable,
} from 'homebridge';

import { AccessoryThisType } from '../VeSyncAccessory';
import { Mode } from '../api/VeSyncFan';
import { DevicePrefix, isLV600S, isNewFormatDevice } from '../api/deviceTypes';
import { debounceSet } from '../utils/debounce';

/**
 * Zero turns the unit off. A positive target may require a change of mode.
 * Select the correct mode for the model before sending the humidity target,
 * and keep the last target visible when the device is off.
 */
const characteristic: {
  get: CharacteristicGetHandler;
  set: CharacteristicSetHandler;
} & AccessoryThisType = {
  get: async function (): Promise<Nullable<CharacteristicValue>> {
    return this.device.targetHumidity;
  },

  set: async function (humidity: CharacteristicValue) {
    const device = this.device;

    return debounceSet(
      device.uuid,
      'TargetHumidity',
      humidity,
      async (finalValue) => {
        if (finalValue <= 0) {
          if (device.isOn || !device.fresh('power'))
            await checked(device.setPower(false));
          this.updateAllCharacteristics();
          return;
        }

        if (!device.isOn) {
          await checked(device.setPower(true));
        }

        const { minHumidityLevel, maxHumidityLevel } = device.deviceType;
        const target = Math.min(
          maxHumidityLevel,
          Math.max(minHumidityLevel, Math.round(finalValue)),
        );

        // Older LV600S models use Auto. Newer ones call it Humidity.
        // AutoPro models vary by which target mode their firmware accepts.
        let targetMode: Mode;
        if (
          (isLV600S(device.model) && isNewFormatDevice(device.model)) ||
          (device.deviceType.hasAutoProMode &&
            device.deviceType.humiditySliderTargetsAutoMode)
        ) {
          targetMode = Mode.Humidity;
        } else if (device.deviceType.hasAutoProMode) {
          targetMode = Mode.AutoPro;
        } else {
          targetMode = Mode.Auto;
        }

        // LV600S / Oasis cannot change target humidity in Sleep mode
        const canSetTargetHumidityInSleep =
          !isLV600S(device.model) &&
          !device.model.startsWith(DevicePrefix.OASIS) &&
          !device.model.startsWith(DevicePrefix.OASIS_1000S);

        // Switch to auto-like mode if currently in Manual or Sleep (for LV600S/Oasis)
        const requiresModeChange =
          device.mode === Mode.Manual ||
          (device.mode === Mode.Sleep && !canSetTargetHumidityInSleep);

        if (requiresModeChange) {
          await checked(device.changeMode(targetMode));
        }

        await checked(device.setTargetHumidity(target));

        this.updateAllCharacteristics();
      },
    );
  },
};

export default characteristic;
