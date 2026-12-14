import { checked, ordered } from '../utils/write';
import {
  CharacteristicGetHandler,
  CharacteristicSetHandler,
  CharacteristicValue,
  Nullable,
} from 'homebridge';
import { Mode } from '../api/VeSyncFan';

import { AccessoryThisType } from '../VeSyncAccessory';

/**
 * On selects AutoPro. When leaving AutoPro, use the model's supported
 * humidity mode or fall back to manual control.
 */
const characteristic: {
  get: CharacteristicGetHandler;
  set: CharacteristicSetHandler;
} & AccessoryThisType = {
  get: async function (): Promise<Nullable<CharacteristicValue>> {
    if (!this.device.isOn) {
      return false;
    }

    return this.device.mode === Mode.AutoPro;
  },

  set: async function (value: CharacteristicValue) {
    return ordered(this.device.uuid, async () => {
      switch (value) {
        case true:
          await checked(this.device.changeMode(Mode.AutoPro));
          this.updateAllCharacteristics();
          break;
        case false:
          // Turn off AutoPro Mode - return to Humidity (Smart) mode on devices
          // where that's confirmed valid, otherwise fall back to Manual (matches
          // the target humidity slider's mode selection in TargetHumidity.ts)
          await checked(
            this.device.changeMode(
              this.device.deviceType.humiditySliderTargetsAutoMode
                ? Mode.Humidity
                : Mode.Manual,
            ),
          );
          this.updateAllCharacteristics();
          break;
      }
    });
  },
};

export default characteristic;
