import { toPercent } from './utils/levels';
import { timing } from './utils/timing';
import { boundedWrite } from './utils/write';
import { Service, CharacteristicSetHandler } from 'homebridge';

import Platform, { VeSyncPlatformAccessory } from './platform';
import CurrentState, { currentState } from './characteristics/CurrentState';
import Humidity from './characteristics/Humidity';
import Active from './characteristics/Active';
import VeSyncFan from './api/VeSyncFan';
import MistLevel from './characteristics/MistLevel';
import TargetState from './characteristics/TargetState';
import SleepState from './characteristics/SleepState';
import LightBrightness from './characteristics/LightBrightness';
import DisplayState from './characteristics/DisplayState';
import TargetHumidity from './characteristics/TargetHumidity';
import LightState from './characteristics/LightState';
import WarmMistLevel from './characteristics/WarmMistLevel';
import WarmActive from './characteristics/WarmActive';
import AutoProState from './characteristics/AutoProState';
import ChildLock from './characteristics/ChildLock';
import AutoDrying from './characteristics/AutoDrying';

const HumidifierName = 'Humidifier';
const HumiditySensorName = 'Humidity Sensor';
const MistName = 'Mist';
const CoolMistName = 'Cool Mist';
const WarmMistName = 'Warm Mist';
const NightLightName = 'Night Light';
const SleepModeName = 'Sleep Mode';
const DisplayName = 'Display';
const AutoProModeName = 'AutoPro Mode';
const AutoDryName = 'Auto Dry';
const FilterSensorName = 'Replace Filter';
const WaterSensorName = 'Water Tank Empty';

/** Default filterWarningLevel (%) when options.filterWarningLevel is unset. */
const DEFAULT_FILTER_WARNING_LEVEL = 10;

export type AccessoryThisType = ThisType<{
  humidifierService: Service;
  platform: Platform;
  device: VeSyncFan;
  accessory: VeSyncPlatformAccessory;
  updateAllCharacteristics: () => void;
}>;

/**
 * VeSyncAccessory represents a single Levoit humidifier device in HomeKit.
 * It manages all services and characteristics for the device, including background
 * polling to keep device state synchronized without blocking HomeKit read requests.
 */
export default class VeSyncAccessory {
  private readonly humidifierService: Service;
  private readonly humiditySensorService: Service | undefined;
  private readonly lightService: Service | undefined;
  private readonly sleepService: Service | undefined;
  private readonly displayService: Service | undefined;
  private readonly mistService: Service | undefined;
  private readonly warmMistService: Service | undefined;
  private readonly autoProService: Service | undefined;
  private readonly autoDryService: Service | undefined;
  private readonly filterSensorService: Service | undefined;
  private readonly waterSensorService: Service | undefined;
  private readonly filterWarningLevel: number;
  private readonly hasChildLock: boolean;

  // Only one scheduled poll owns the next refresh. A write can replace it
  // while an older read is still in flight, so each schedule has a revision.
  private pollTimer: NodeJS.Timeout | null = null;
  private readonly basePollMs: number;
  private stopped = false;
  private pollRevision = 0;

  public get UUID() {
    return this.device.uuid.toString();
  }

  constructor(
    private readonly platform: Platform,
    private readonly accessory: VeSyncPlatformAccessory,
    private readonly device: VeSyncFan,
  ) {
    const config = platform.config;
    const accessories = config.accessories ? config.accessories : {};
    const configuredPollingSeconds = Number(config.options?.pollingInterval);
    this.basePollMs =
      (Number.isFinite(configuredPollingSeconds) && configuredPollingSeconds > 0
        ? Math.max(configuredPollingSeconds, 10)
        : 30) * 1000;

    const configuredWarning = Number(config.options?.filterWarningLevel);
    this.filterWarningLevel =
      config.options?.filterWarningLevel !== undefined &&
      Number.isFinite(configuredWarning)
        ? Math.max(0, Math.min(100, configuredWarning))
        : DEFAULT_FILTER_WARNING_LEVEL;

    this.hasChildLock =
      !!this.device.deviceType.hasChildLock && accessories.child_lock !== false;

    this.setupAccessoryInfo();
    this.humidifierService = this.setupHumidifierService();
    this.mistService = this.setupMistService(accessories);
    this.displayService = this.setupDisplayService(accessories);
    this.humiditySensorService = this.setupHumiditySensorService(accessories);
    this.warmMistService = this.setupWarmMistService(accessories);
    this.sleepService = this.setupSleepService(accessories);
    this.lightService = this.setupLightService(accessories);
    this.autoProService = this.setupAutoProService(accessories);
    this.autoDryService = this.setupAutoDryService(accessories);
    this.filterSensorService = this.setupFilterSensorService(accessories);
    this.waterSensorService = this.setupWaterSensorService(accessories);

    this.startPolling();
  }

  private setupAccessoryInfo(): void {
    const { manufacturer, model, mac } = this.device;
    this.accessory
      .getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(
        this.platform.Characteristic.Manufacturer,
        manufacturer,
      )
      .setCharacteristic(this.platform.Characteristic.Model, model)
      .setCharacteristic(this.platform.Characteristic.SerialNumber, mac);
  }

  private setupHumidifierService(): Service {
    let service = this.accessory.getService(HumidifierName);
    if (!service) {
      service = new this.platform.Service.HumidifierDehumidifier(
        HumidifierName,
        HumidifierName,
      );
      this.accessory.addService(service);
    }
    this.ensureConfiguredName(service, HumidifierName);
    service.setPrimaryService(true);

    service
      .getCharacteristic(this.platform.Characteristic.Active)
      .onGet(Active.get.bind(this))
      .onSet(this.write('Active', Active.set.bind(this)));

    // HAP defaults to Auto. Seed the supported target before narrowing
    // the allowed values so a new accessory starts in a valid state.
    const target =
      this.platform.Characteristic.TargetHumidifierDehumidifierState;
    const current =
      this.platform.Characteristic.CurrentHumidifierDehumidifierState;
    service
      .getCharacteristic(target)
      .updateValue(target.HUMIDIFIER)
      .setProps({ validValues: [target.HUMIDIFIER] })
      .onGet(TargetState.get.bind(this));

    service
      .getCharacteristic(current)
      .setProps({
        validValues: [current.INACTIVE, current.IDLE, current.HUMIDIFYING],
      })
      .onGet(CurrentState.get.bind(this));

    service
      .getCharacteristic(
        this.platform.Characteristic.RelativeHumidityHumidifierThreshold,
      )
      .setProps({ minStep: 1, minValue: 0, maxValue: 100 })
      .onGet(TargetHumidity.get.bind(this))
      .onSet(this.write('TargetHumidity', TargetHumidity.set.bind(this)));

    service
      .getCharacteristic(this.platform.Characteristic.CurrentRelativeHumidity)
      .onGet(Humidity.get.bind(this));

    if (this.hasChildLock) {
      service
        .getCharacteristic(this.platform.Characteristic.LockPhysicalControls)
        .onGet(ChildLock.get.bind(this))
        .onSet(this.write('ChildLock', ChildLock.set.bind(this)));
    } else if (
      service.testCharacteristic(
        this.platform.Characteristic.LockPhysicalControls,
      )
    ) {
      // Remove a previously-added characteristic if child_lock was turned off
      // in config (or the cached accessory predates a device-support change).
      service.removeCharacteristic(
        service.getCharacteristic(
          this.platform.Characteristic.LockPhysicalControls,
        ),
      );
    }

    return service;
  }

  /** Keep the saved per-service name. Older releases appended another
   * optional ConfiguredName on every restart, even when already present.
   */
  private ensureConfiguredName(service: Service, name: string): void {
    const type = this.platform.Characteristic.ConfiguredName;
    const entries = service.optionalCharacteristics;
    let found = false;
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].UUID !== type.UUID) continue;
      if (found) entries.splice(i, 1);
      found = true;
    }
    if (!found) service.addOptionalCharacteristic(type);
    const characteristic = service.getCharacteristic(type);
    if (!characteristic.value) characteristic.updateValue(name);
  }

  /**
   * Gets or creates a service with ConfiguredName support.
   * Returns undefined and removes the service if the accessory config disables it.
   */
  private getOrCreateService(
    serviceType: typeof Service,
    name: string,
    enabled: boolean,
    fallbackName?: string,
  ): Service | undefined {
    if (enabled) {
      let service = this.accessory.getService(name);
      if (!service) {
        service = new serviceType(name, name);
        this.accessory.addService(service);
      }
      this.ensureConfiguredName(service, name);
      return service;
    }

    const existing =
      this.accessory.getService(name) ||
      (fallbackName ? this.accessory.getService(fallbackName) : undefined);
    if (existing) {
      this.platform.log.info(`Removing ${name} service.`);
      this.accessory.removeService(existing);
    }
    return undefined;
  }

  private setupMistService(
    accessories: Record<string, unknown>,
  ): Service | undefined {
    const enabled =
      accessories.mist !== false && accessories.cool_mist !== false;
    const service = this.getOrCreateService(
      this.platform.Service.Fan,
      MistName,
      enabled,
      CoolMistName,
    );

    if (!service) {
      return undefined;
    }

    service
      .getCharacteristic(this.platform.Characteristic.On)
      .onGet(Active.get.bind(this))
      .onSet(this.write('Active', Active.set.bind(this)));

    service
      .getCharacteristic(this.platform.Characteristic.RotationSpeed)
      // Earlier builds cached discrete device levels. HAP merges properties,
      // so only an explicit null clears the old restriction on a restored slider.
      .setProps({ validValues: null, minStep: 1, minValue: 0, maxValue: 100 })
      .onGet(MistLevel.get.bind(this))
      .onSet(this.write('MistLevel', MistLevel.set.bind(this)));

    this.humidifierService.addLinkedService(service);
    return service;
  }

  private setupDisplayService(
    accessories: Record<string, unknown>,
  ): Service | undefined {
    const service = this.getOrCreateService(
      this.platform.Service.Switch,
      DisplayName,
      accessories.display !== false,
    );

    if (!service) {
      return undefined;
    }

    this.humidifierService.addLinkedService(service);
    service
      .getCharacteristic(this.platform.Characteristic.On)
      .onGet(DisplayState.get.bind(this))
      .onSet(this.write('DisplayState', DisplayState.set.bind(this)));
    return service;
  }

  private setupHumiditySensorService(
    accessories: Record<string, unknown>,
  ): Service | undefined {
    const service = this.getOrCreateService(
      this.platform.Service.HumiditySensor,
      HumiditySensorName,
      accessories.humidity_sensor !== false,
    );

    if (!service) {
      return undefined;
    }

    this.humidifierService.addLinkedService(service);
    service
      .getCharacteristic(this.platform.Characteristic.CurrentRelativeHumidity)
      .onGet(Humidity.get.bind(this));
    return service;
  }

  private setupWarmMistService(
    accessories: Record<string, unknown>,
  ): Service | undefined {
    const enabled =
      this.device.deviceType.hasWarmMode && accessories.warm_mist !== false;
    const service = this.getOrCreateService(
      this.platform.Service.Fan,
      WarmMistName,
      enabled,
    );

    if (!service) {
      return undefined;
    }

    this.humidifierService.addLinkedService(service);

    service
      .getCharacteristic(this.platform.Characteristic.On)
      .onGet(WarmActive.get.bind(this))
      .onSet(this.write('WarmActive', WarmActive.set.bind(this)));

    service
      .getCharacteristic(this.platform.Characteristic.RotationSpeed)
      // Warm Mist has its own legacy list, independent of the main slider.
      .setProps({ validValues: null, minStep: 1, minValue: 0, maxValue: 100 })
      .onGet(WarmMistLevel.get.bind(this))
      .onSet(this.write('WarmMistLevel', WarmMistLevel.set.bind(this)));

    return service;
  }

  private setupSleepService(
    accessories: Record<string, unknown>,
  ): Service | undefined {
    const enabled =
      this.device.deviceType.hasSleepMode && accessories.sleep_mode !== false;
    const service = this.getOrCreateService(
      this.platform.Service.Switch,
      SleepModeName,
      enabled,
    );

    if (!service) {
      return undefined;
    }

    this.humidifierService.addLinkedService(service);
    service
      .getCharacteristic(this.platform.Characteristic.On)
      .onGet(SleepState.get.bind(this))
      .onSet(this.write('SleepState', SleepState.set.bind(this)));
    return service;
  }

  private setupLightService(
    accessories: Record<string, unknown>,
  ): Service | undefined {
    const enabled =
      this.device.deviceType.hasLight && accessories.night_light !== false;
    const service = this.getOrCreateService(
      this.platform.Service.Lightbulb,
      NightLightName,
      enabled,
    );

    if (!service) {
      return undefined;
    }

    this.humidifierService.addLinkedService(service);

    service
      .getCharacteristic(this.platform.Characteristic.On)
      .onGet(LightState.get.bind(this))
      .onSet(this.write('LightState', LightState.set.bind(this)));

    const props = this.device.deviceType.hasColorMode
      ? { minValue: 39, maxValue: 100 }
      : {
          minStep: 25,
          minValue: 0,
          maxValue: 100,
          validValues: [0, 25, 50, 75, 100],
        };

    service
      .getCharacteristic(this.platform.Characteristic.Brightness)
      .setProps(props)
      .onGet(LightBrightness.get.bind(this))
      .onSet(this.write('LightBrightness', LightBrightness.set.bind(this)));

    return service;
  }

  private setupAutoProService(
    accessories: Record<string, unknown>,
  ): Service | undefined {
    const enabled =
      !!this.device.deviceType.hasAutoProMode && accessories.auto_pro !== false;
    const service = this.getOrCreateService(
      this.platform.Service.Switch,
      AutoProModeName,
      enabled,
    );

    if (!service) {
      return undefined;
    }

    this.humidifierService.addLinkedService(service);
    service
      .getCharacteristic(this.platform.Characteristic.On)
      .onGet(AutoProState.get.bind(this))
      .onSet(this.write('AutoProState', AutoProState.set.bind(this)));
    return service;
  }

  private setupAutoDryService(
    accessories: Record<string, unknown>,
  ): Service | undefined {
    const enabled =
      !!this.device.deviceType.hasDryingMode &&
      accessories.auto_drying !== false;
    const service = this.getOrCreateService(
      this.platform.Service.Switch,
      AutoDryName,
      enabled,
    );

    if (!service) {
      return undefined;
    }

    this.humidifierService.addLinkedService(service);
    service
      .getCharacteristic(this.platform.Characteristic.On)
      .onGet(AutoDrying.get.bind(this))
      .onSet(this.write('AutoDrying', AutoDrying.set.bind(this)));
    return service;
  }

  /**
   * Contact sensor that opens (CONTACT_NOT_DETECTED) when filter life drops to
   * or below options.filterWarningLevel. A contact sensor rather than
   * FilterMaintenance so it can trigger Home app automations/notifications.
   */
  private setupFilterSensorService(
    accessories: Record<string, unknown>,
  ): Service | undefined {
    const enabled =
      !!this.device.deviceType.hasFilterLife &&
      accessories.filter_replacement !== false;
    const service = this.getOrCreateService(
      this.platform.Service.ContactSensor,
      FilterSensorName,
      enabled,
    );
    if (!service) {
      return undefined;
    }

    this.humidifierService.addLinkedService(service);
    service
      .getCharacteristic(this.platform.Characteristic.ContactSensorState)
      .onGet(() => this.contactState(this.filterNeedsReplacement()));
    return service;
  }

  /**
   * Contact sensor that opens (CONTACT_NOT_DETECTED) when the device reports
   * its water tank is empty. Every model reports this (waterLacksState on
   * new-format devices, water_lacks on old ones).
   */
  private setupWaterSensorService(
    accessories: Record<string, unknown>,
  ): Service | undefined {
    const service = this.getOrCreateService(
      this.platform.Service.ContactSensor,
      WaterSensorName,
      accessories.water_empty !== false,
    );
    if (!service) {
      return undefined;
    }

    this.humidifierService.addLinkedService(service);
    service
      .getCharacteristic(this.platform.Characteristic.ContactSensorState)
      .onGet(() => this.contactState(this.device.waterLacks));
    return service;
  }

  private filterNeedsReplacement(): boolean {
    const life = this.device.filterLife;
    return life !== undefined && life <= this.filterWarningLevel;
  }

  private contactState(needsAttention: boolean): number {
    const { ContactSensorState } = this.platform.Characteristic;
    return needsAttention
      ? ContactSensorState.CONTACT_NOT_DETECTED
      : ContactSensorState.CONTACT_DETECTED;
  }

  /**
   * All characteristic writes cross this boundary. The device owns confirmed
   * state, while this adapter owns HomeKit status codes and notifications.
   * A failed second step can leave a successful first step to publish.
   */
  private write(
    name: string,
    handler: CharacteristicSetHandler,
  ): CharacteristicSetHandler {
    const run = boundedWrite(handler);
    return async (...args) => {
      const start = Date.now();
      let success = false;
      try {
        await run(...args);
        success = true;
      } catch (error) {
        this.device.invalidate();
        const { HapStatusError, HAPStatus } = this.platform.api.hap;
        if (error instanceof HapStatusError) throw error;
        this.platform.log.warn(
          `VeSync write failed for ${name} after ${Date.now() - start} ms`,
        );
        throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      } finally {
        this.platform.log.debug(
          `Write ${name} ms=${Date.now() - start} success=${success}`,
        );
        // HAP stores the raw requested percentage after the setter returns.
        // Publish the normalized level and any successful intermediate steps then.
        setImmediate(() => {
          if (this.stopped) return;
          try {
            this.updateAllCharacteristics();
          } catch {
            this.platform.log.warn('Could not publish reconciled state');
          }
          this.schedule(timing.verifyAfterWrite, true);
        });
      }
    };
  }

  private startPolling() {
    this.updateAllCharacteristics();
    this.schedule(this.nextDelay(), false);
  }

  /** Back off on failure without shortening a user-configured slow interval. */
  private nextDelay() {
    const base = this.basePollMs;
    const failures = this.device.failureCount;
    if (failures)
      return Math.max(
        base,
        Math.min(timing.maxPollBackoff, base * 2 ** Math.min(5, failures)),
      );
    return this.device.isOn ? base : Math.max(base, timing.offPollFloor);
  }

  /**
   * Reschedule after completion so slow polls cannot accumulate. A superseded
   * read may refresh the model but must not displace a follow-up verification.
   */
  private schedule(delay: number, force: boolean) {
    if (this.stopped) return;
    const revision = ++this.pollRevision;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(
      async () => {
        try {
          await this.device.updateInfo(force);
          if (!this.stopped && revision === this.pollRevision)
            this.updateAllCharacteristics();
        } catch {
          this.platform.log.warn('Status synchronization failed');
        } finally {
          if (revision === this.pollRevision)
            this.schedule(this.nextDelay(), false);
        }
      },
      Math.max(delay, this.device.quotaDelay),
    );
    this.pollTimer.unref();
  }

  public stopPolling() {
    this.stopped = true;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  /**
   * Updates all HomeKit characteristics to match current device state.
   * Call this after any device command to immediately reflect changes in HomeKit.
   */
  public updateAllCharacteristics(): void {
    const { device } = this;

    this.updateHumidifierCharacteristics(device);
    this.updateOptionalServiceCharacteristics(device);
  }

  private updateHumidifierCharacteristics(device: VeSyncFan): void {
    this.humidifierService
      .getCharacteristic(this.platform.Characteristic.Active)
      .updateValue(device.isOn ? 1 : 0);

    this.humidifierService
      .getCharacteristic(
        this.platform.Characteristic.CurrentHumidifierDehumidifierState,
      )
      .updateValue(currentState(device, this.platform));

    this.humidifierService
      .getCharacteristic(
        this.platform.Characteristic.RelativeHumidityHumidifierThreshold,
      )
      .updateValue(device.targetHumidity);

    this.humidifierService
      .getCharacteristic(this.platform.Characteristic.CurrentRelativeHumidity)
      .updateValue(device.humidityLevel);

    if (this.hasChildLock) {
      this.humidifierService
        .getCharacteristic(this.platform.Characteristic.LockPhysicalControls)
        .updateValue(
          device.childLock
            ? this.platform.Characteristic.LockPhysicalControls
                .CONTROL_LOCK_ENABLED
            : this.platform.Characteristic.LockPhysicalControls
                .CONTROL_LOCK_DISABLED,
        );
    }
  }

  private updateOptionalServiceCharacteristics(device: VeSyncFan): void {
    if (this.humiditySensorService) {
      this.humiditySensorService
        .getCharacteristic(this.platform.Characteristic.CurrentRelativeHumidity)
        .updateValue(device.humidityLevel);
    }

    if (this.mistService) {
      this.mistService
        .getCharacteristic(this.platform.Characteristic.On)
        .updateValue(device.isOn);
      const mistPct = device.isOn
        ? toPercent(device.mistLevel, device.deviceType.mistLevels)
        : 0;
      this.mistService
        .getCharacteristic(this.platform.Characteristic.RotationSpeed)
        .updateValue(mistPct);
    }

    if (this.warmMistService) {
      this.warmMistService
        .getCharacteristic(this.platform.Characteristic.On)
        .updateValue(device.isOn && device.warmEnabled);
      const maxWarm = device.deviceType.warmMistLevels ?? 0;
      const warmPct =
        device.isOn && device.warmEnabled
          ? toPercent(device.warmLevel, maxWarm)
          : 0;
      this.warmMistService
        .getCharacteristic(this.platform.Characteristic.RotationSpeed)
        .updateValue(warmPct);
    }

    if (this.lightService) {
      this.lightService
        .getCharacteristic(this.platform.Characteristic.On)
        .updateValue(device.isLightOn);
      this.lightService
        .getCharacteristic(this.platform.Characteristic.Brightness)
        .updateValue(device.brightnessLevel);
    }

    if (this.displayService) {
      this.displayService
        .getCharacteristic(this.platform.Characteristic.On)
        .updateValue(device.isOn && device.displayOn);
    }

    if (this.sleepService) {
      this.sleepService
        .getCharacteristic(this.platform.Characteristic.On)
        .updateValue(device.isOn && device.mode === 'sleep');
    }

    if (this.autoProService) {
      this.autoProService
        .getCharacteristic(this.platform.Characteristic.On)
        .updateValue(device.isOn && device.mode === 'autoPro');
    }

    if (this.autoDryService) {
      // Persistent setting, so not gated on device.isOn
      this.autoDryService
        .getCharacteristic(this.platform.Characteristic.On)
        .updateValue(device.autoDrying);
    }

    if (this.filterSensorService) {
      this.filterSensorService
        .getCharacteristic(this.platform.Characteristic.ContactSensorState)
        .updateValue(this.contactState(this.filterNeedsReplacement()));
    }

    if (this.waterSensorService) {
      this.waterSensorService
        .getCharacteristic(this.platform.Characteristic.ContactSensorState)
        .updateValue(this.contactState(device.waterLacks));
    }
  }
}
