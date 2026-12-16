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

        // The LV600S rejects targets in Manual and Sleep. changeMode
        // skips a fresh match and confirms any transition with VeSync.
        if (isLV600S(device.model)) {
          await checked(device.changeMode(Mode.Humidity));
        } else {
          // Oasis must leave Sleep. Other families can keep their sleep
          // settings while the target changes.
          const oasis =
            device.model.startsWith(DevicePrefix.OASIS) ||
            device.model.startsWith(DevicePrefix.OASIS_1000S);
          if (
            device.mode === Mode.Manual ||
            (oasis && device.mode === Mode.Sleep)
          ) {
            const mode =
              device.deviceType.hasAutoProMode &&
              device.deviceType.humiditySliderTargetsAutoMode
                ? Mode.Humidity
                : Mode.Auto;
            await checked(device.changeMode(mode));
          }
        }

        await checked(device.setTargetHumidity(target));

        this.updateAllCharacteristics();
      },
    );
  },
};

export default characteristic;
