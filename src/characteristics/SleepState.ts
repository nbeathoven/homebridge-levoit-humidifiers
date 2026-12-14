import { checked, ordered } from '../utils/write';
import {
  CharacteristicGetHandler,
  CharacteristicSetHandler,
  CharacteristicValue,
  Nullable,
} from 'homebridge';
import { Mode } from '../api/VeSyncFan';

import { AccessoryThisType } from '../VeSyncAccessory';
import { isSuperior6000S } from '../api/deviceTypes';

/**
 * Some models manage humidity and warm mist internally during sleep.
 * Leaving sleep restores the automatic mode supported by the model.
 */
const characteristic: {
  get: CharacteristicGetHandler;
  set: CharacteristicSetHandler;
} & AccessoryThisType = {
  get: async function (): Promise<Nullable<CharacteristicValue>> {
    if (!this.device.isOn) {
      return false;
    }

    return this.device.mode === Mode.Sleep;
  },

  set: async function (value: CharacteristicValue) {
    return ordered(this.device.uuid, async () => {
      switch (value) {
        case true:
          await checked(this.device.changeMode(Mode.Sleep));
          this.updateAllCharacteristics();
          break;
        case false:
          // Superior 6000S models (LEH-S601S/LEH-S602S) have both Auto and Humidity
          // modes, use Humidity since Auto has its own switch (AutoPro)
          if (isSuperior6000S(this.device.model)) {
            await checked(this.device.changeMode(Mode.Humidity));
            this.updateAllCharacteristics();
            break;
          } else {
            await checked(this.device.changeMode(Mode.Auto));
            this.updateAllCharacteristics();
            break;
          }
      }
    });
  },
};

export default characteristic;
