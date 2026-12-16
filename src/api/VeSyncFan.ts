import { setTimeout as delay } from 'node:timers/promises';
import { writeSignal } from '../utils/write';
import { timing } from '../utils/timing';
import AsyncLock from 'async-lock';
import deviceTypes, {
  DeviceType,
  isLV600S,
  isNewFormatDevice,
} from './deviceTypes';

import VeSync, { BypassMethod, DeviceResult } from './VeSync';

export enum Mode {
  Manual = 'manual',
  Sleep = 'sleep',
  Auto = 'auto',
  AutoPro = 'autoPro',
  Humidity = 'humidity',
  /** Fan only, no humidification (Superior Studio 450S) */
  Fan = 'fan',
}

/**
 * Shape of a single entry in the VeSync device list API response
 * (cloud/v2/deviceManaged/devices), for devices of type 'wifi-air'.
 */
export interface DeviceListItem {
  deviceName: string;
  mode: Mode;
  deviceStatus: boolean;
  mistLevel: number;
  warmLevel: number;
  warmEnabled: boolean;
  brightnessLevel: number;
  humidity: number;
  targetHumidity: number;
  targetReached: boolean;
  lightOn: string;
  lightSpeed: number;
  red: number;
  blue: number;
  green: number;
  colorMode: string;
  colorSliderLocation: number;
  configModule: string;
  cid: string;
  deviceRegion: string;
  deviceType: string;
  macID: string;
  uuid: string;
  type: string;
}

// Only these fields can be confirmed independently by a write.
// Keeping the keys typed prevents typos from bypassing stale-read protection.
type Control =
  | 'power'
  | 'mode'
  | 'mist'
  | 'warm'
  | 'target'
  | 'display'
  | 'light'
  | 'childLock'
  | 'drying';

/** The two VeSync payload formats use booleans and numeric switches. */
function readSwitch(value: unknown): boolean | undefined {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  return undefined;
}

/** Reject malformed telemetry rather than turning a missing field into zero. */
function inRange(value: unknown, max = 100): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= max
  );
}

/**
 * VeSyncFan represents a single Levoit humidifier device.
 * Manages device state, API communication, and provides methods to control the device.
 */
export default class VeSyncFan {
  private readonly lock: AsyncLock = new AsyncLock();
  public readonly deviceType: DeviceType;

  // Refresh time controls polling. Field timestamps control write suppression.
  // A response can update humidity without confirming the mist setting.
  private lastRefreshAt = 0;
  private readonly confirmedAt = new Map<Control, number>();
  private readonly protectedUntil = new Map<Control, number>();
  private failures = 0;
  // An explicit offline response and a network timeout have different UI rules.
  private offline = false;

  public get explicitlyOffline() {
    return this.offline;
  }

  /** Warm mist must never implicitly turn the main humidifier on. */
  public async canEnableHeat() {
    if (!this.fresh('power')) await this.updateInfo(true);
    return this.isOn && this.fresh('power');
  }
  public get failureCount() {
    return this.failures;
  }
  public get quotaDelay() {
    return this.client.quotaDelay || 0;
  }
  public get lastSuccessfulRefresh() {
    return this.lastRefreshAt;
  }

  // A missing field is not proof that its previous value is still current.
  public fresh(key: Control): boolean {
    const stamp = this.confirmedAt.get(key);
    return stamp !== undefined && Date.now() - stamp < timing.freshForWrite;
  }

  /** Retain display values, but allow the user to reissue the same command. */
  public invalidate() {
    this.confirmedAt.clear();
  }

  /** Mark successful commands before a lagging status response can undo them. */
  private acknowledge(...keys: Control[]) {
    const now = Date.now();
    // A stale power-off snapshot would also clear both mist controls.
    if (keys.includes('mist') || keys.includes('warm'))
      this.protectedUntil.set('power', now + timing.cloudGrace);
    for (const key of keys) {
      this.confirmedAt.set(key, now);
      this.protectedUntil.set(key, now + timing.cloudGrace);
    }
  }

  /** Compare the poll start time with the write, even if the response arrived late. */
  private accept(key: Control, started: number) {
    if (started < (this.protectedUntil.get(key) ?? 0)) return false;
    this.protectedUntil.delete(key);
    this.confirmedAt.set(key, started);
    return true;
  }

  private _displayOn = true;

  /**
   * Physical child lock state. Not reset on power-off (like mode) since it's
   * a safety setting independent of power state, not something the device
   * clears when turned off.
   */
  private _childLock = false;

  /**
   * Automatic filter drying after shutoff. Like child lock, a persistent
   * setting that isn't reset on power-off.
   */
  private _autoDrying = false;

  /** True when the device reports its water tank is empty. */
  private _waterLacks = false;

  /**
   * Remaining wick filter life (0-100), or undefined for devices that don't
   * report it (see DeviceType.hasFilterLife).
   */
  private _filterLife: number | undefined = undefined;

  public readonly manufacturer = 'Levoit';

  /**
   * Clear powered outputs while preserving measurements and preferences.
   * A transient transport error must never call this method.
   */
  private resetStateToOff(): void {
    this._isOn = false;
    this._warmEnabled = false;
    this._displayOn = false;
    this._mistLevel = 0;
    this._warmLevel = 0;
    this._brightnessLevel = 0;
    this._lightOn = 'off';
  }

  public get humidityLevel() {
    return this._humidityLevel;
  }

  public get targetHumidity() {
    return this._targetHumidity;
  }

  public get displayOn() {
    return this._displayOn;
  }

  public get brightnessLevel() {
    return this._brightnessLevel;
  }

  public get mistLevel() {
    return this._mistLevel;
  }

  public get warmLevel() {
    return this._warmLevel;
  }

  public get warmEnabled() {
    return this._warmEnabled;
  }

  public get childLock() {
    return this._childLock;
  }

  public get autoDrying() {
    return this._autoDrying;
  }

  /**
   * Whether the device is actively humidifying: on, target not yet reached,
   * and not in Manual or Fan mode. Drives CurrentHumidifierDehumidifierState.
   */
  public get isHumidifying() {
    return (
      this._isOn &&
      !this._targetReached &&
      this._mode !== Mode.Manual &&
      this._mode !== Mode.Fan
    );
  }

  public get waterLacks() {
    return this._waterLacks;
  }

  public get filterLife() {
    return this._filterLife;
  }

  /** Reads and pushed light events must follow the same model-specific rule. */
  public get isLightOn() {
    return this.deviceType.hasColorMode
      ? this._lightOn === 'on'
      : this._brightnessLevel > 0;
  }

  public get lightOn() {
    return this._lightOn;
  }

  public get mode() {
    return this._mode;
  }

  public get targetReached() {
    return this._targetReached;
  }

  public get isOn() {
    return this._isOn;
  }

  constructor(
    private readonly client: VeSync,
    public readonly name: string,
    private _mode: Mode,
    private _isOn: boolean,
    private _mistLevel: number,
    private _warmLevel: number,
    private _warmEnabled: boolean,
    private _brightnessLevel: number,
    private _humidityLevel: number,
    private _targetHumidity: number,
    private _targetReached: boolean,
    private _lightOn: string,
    private _lightSpeed: number,
    private _red: number,
    private _blue: number,
    private _green: number,
    private _colorMode: string,
    private _colorSliderLocation: number,
    public readonly configModule: string,
    public readonly cid: string,
    public readonly region: string,
    public readonly model: string,
    public readonly mac: string,
    public readonly uuid: string,
  ) {
    this.deviceType = deviceTypes.find(({ isValid }) => isValid(this.model))!;
  }

  /**
   * Stores the last non-zero target humidity to restore when device is turned back on.
   * This preserves user preferences across power cycles.
   */
  private _lastTargetHumidity = 0;

  /**
   * Picks the new-format or old-format command payload for this device.
   * Most set-commands need entirely different JSON field names between newer
   * devices (camelCase, e.g. LUH-N451S-, LUH-A603S-) and older ones (snake_case).
   */
  private formatPayload<T>(newFormat: T, oldFormat: T): T {
    return isNewFormatDevice(this.model) ? newFormat : oldFormat;
  }

  /**
   * Sets the device power state (on/off).
   * When turning off, resets related state values to 0.
   * When turning on, restores the last known target humidity from memory.
   *
   * @param power - true to turn on, false to turn off
   * @returns true if successful, false otherwise
   */
  public async setPower(power: boolean): Promise<boolean> {
    this.client.log.info('Setting Power to ' + power);
    const switchJson = this.formatPayload(
      { powerSwitch: power ? 1 : 0, id: 0 },
      { enabled: power, id: 0 },
    );
    const success = await this.client.sendCommand(
      this,
      BypassMethod.SWITCH,
      switchJson,
    );

    if (success) {
      this.offline = false;
      this.acknowledge('power');
      this._isOn = power;
      if (!this._isOn) {
        // Power-off clears the outputs. Keep the saved target and mode so
        // HomeKit can still display the user's settings while the unit is off.
        if (this._targetHumidity > 0) {
          this._lastTargetHumidity = this._targetHumidity;
        }

        this.acknowledge('mist', 'warm', 'display', 'light');
        this.resetStateToOff();
      } else {
        // A mode reported while off may differ from the resumed mode.
        if (isLV600S(this.model)) this.confirmedAt.delete('mode');
        // Bridge a missing start-up reading until the next successful poll.
        if (this._targetHumidity === 0 && this._lastTargetHumidity > 0) {
          this._targetHumidity = this._lastTargetHumidity;
        } else if (this._targetHumidity === 0) {
          // Fallback default if no previous value exists
          this._targetHumidity = 55;
        }
      }
    } else {
      this.client.log.error(
        'Power command rejected, keeping last confirmed state.',
      );
    }

    return success;
  }

  /**
   * Sets the target humidity percentage for Auto/Humidity mode.
   * Handles different JSON field names for new vs old device formats.
   *
   * @param level - Target humidity percentage (device-specific range, typically 30-80% or 40-80%)
   * @returns true if successful, false otherwise
   */
  public async setTargetHumidity(level: number): Promise<boolean> {
    this.client.log.info('Setting Target Humidity to ' + level);

    // Oasis 1000 uses camelcase instead of snakecase
    const humidityJson = this.formatPayload(
      { targetHumidity: level, id: 0 },
      { target_humidity: level, id: 0 },
    );

    const success = await this.client.sendCommand(
      this,
      BypassMethod.HUMIDITY,
      humidityJson,
    );

    if (success) {
      this.acknowledge('target');
      this._targetHumidity = level;
    }

    return success;
  }

  /**
   * Changes the device operating mode.
   * Automatically maps Auto mode to the appropriate mode for the device:
   * - LV600S models use "Humidity" mode instead of "Auto"
   * - Models with AutoPro support use "AutoPro" mode instead of "Auto"
   * Skips API call if already in the requested mode.
   *
   * @param mode - The mode to switch to
   * @returns true if successful, false otherwise
   */
  public async changeMode(mode: Mode): Promise<boolean> {
    // Both LV600S generations call automatic control "humidity". Only
    // the payload key differs (mode on A602S, workMode on A603S).
    if (isLV600S(this.model) && mode === Mode.Auto) mode = Mode.Humidity;
    // Some models use "AutoPro" mode instead of "Auto"
    if (this.deviceType.hasAutoProMode && mode == Mode.Auto) {
      mode = Mode.AutoPro;
    }

    // Send the mode key expected by this model family.
    const modeJson = this.formatPayload(
      { workMode: mode.toString() },
      { mode: mode.toString() },
    );
    if (this._mode === mode && this.fresh('mode')) return true;
    this.client.log.info('Changing Mode to ' + mode);
    const success = await this.client.sendCommand(
      this,
      BypassMethod.MODE,
      modeJson,
    );
    if (!success) return false;

    // The LV600S can acknowledge a command without switching modes.
    // Check the raw status before caching the mode or writing its setting.
    if (
      isLV600S(this.model) &&
      (mode === Mode.Humidity || mode === Mode.Manual)
    ) {
      if (!(await this.confirmMode(mode))) return false;
      // A level observed under automatic control cannot confirm the
      // selected Manual setting, even when the two numbers match.
      if (mode === Mode.Manual) this.confirmedAt.delete('mist');
    }

    this.acknowledge('mode');
    this._mode = mode;
    return true;
  }

  /** Allow one delayed status read for cloud lag, without resending the command. */
  private async confirmMode(expected: Mode): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt)
        await delay(timing.modeRetry, undefined, { signal: writeSignal() });
      const status = (await this.client.getDeviceInfo(this))?.result?.result;
      const mode = isNewFormatDevice(this.model)
        ? status?.workMode
        : status?.mode;
      if (mode === expected) return true;
    }
    this.client.log.warn(
      `LV600S did not confirm ${expected} mode. Skipping the requested setting.`,
    );
    return false;
  }

  /**
   * Sets the night light brightness level.
   * For non-RGB devices only. RGB devices should use setLightStatus().
   *
   * @param brightness - Brightness level (0-100)
   * @returns true if successful, false otherwise
   */
  public async setBrightness(brightness: number): Promise<boolean> {
    this.client.log.info('Setting Night Light to ' + brightness);

    const success = await this.client.sendCommand(
      this,
      BypassMethod.NIGHT_LIGHT_BRIGHTNESS,
      {
        night_light_brightness: brightness,
      },
    );

    if (success) {
      this.acknowledge('light');
      this._brightnessLevel = brightness;
    }

    return success;
  }

  /**
   * Sets the device display screen state (on/off).
   * Handles different JSON field names for new vs old device formats.
   *
   * @param power - true to turn display on, false to turn off
   * @returns true if successful, false otherwise
   */
  public async setDisplay(power: boolean): Promise<boolean> {
    this.client.log.info('Setting Display to ' + power);

    // Oasis 1000 uses camelcase instead of snakecase
    const displayJson = this.formatPayload(
      { screenSwitch: power ? 1 : 0, id: 0 },
      { state: power, id: 0 },
    );

    const success = await this.client.sendCommand(
      this,
      BypassMethod.DISPLAY,
      displayJson,
    );

    if (success) {
      this.acknowledge('display');
      this._displayOn = power;
    }

    return success;
  }

  /**
   * Sets the physical child lock state.
   * Only available on devices with child lock capability (Superior 6000S,
   * Sprout Humidifier) - both new-format devices, so there's no old-format
   * payload variant to handle here.
   *
   * @param locked - true to enable the child lock, false to disable it
   * @returns true if successful, false if the device doesn't support child lock
   */
  public async changeChildLock(locked: boolean): Promise<boolean> {
    if (!this.deviceType.hasChildLock) {
      this.client.log.error(
        'Error: Attempted to set child lock on a device without hasChildLock.',
      );
      return false;
    }

    this.client.log.info('Setting Child Lock to ' + locked);

    const success = await this.client.sendCommand(
      this,
      BypassMethod.CHILD_LOCK,
      { childLockSwitch: locked ? 1 : 0 },
    );

    if (success) {
      this.acknowledge('childLock');
      this._childLock = locked;
    }

    return success;
  }

  /**
   * Enables or disables automatic filter drying after shutoff.
   * Only available on devices with drying mode (Superior 6000S, Sprout
   * Humidifier, Superior Studio 450S) - all new-format devices.
   *
   * @param enabled - true to dry the filter automatically after shutoff
   * @returns true if successful, false if the device doesn't support drying mode
   */
  public async changeAutoDrying(enabled: boolean): Promise<boolean> {
    if (!this.deviceType.hasDryingMode) {
      this.client.log.error(
        'Error: Attempted to set auto drying on a device without hasDryingMode.',
      );
      return false;
    }

    this.client.log.info('Setting Auto Drying to ' + enabled);

    const success = await this.client.sendCommand(
      this,
      BypassMethod.DRYING_MODE,
      { autoDryingSwitch: enabled ? 1 : 0 },
    );

    if (success) {
      this.acknowledge('drying');
      this._autoDrying = enabled;
    }

    return success;
  }

  /**
   * Changes the cool mist level.
   * Validates the level is within device limits (1 to mistLevels).
   * Handles different JSON field names for new vs old device formats.
   *
   * @param mistLevel - Mist level (1 to device-specific maximum, typically 9)
   * @returns true if successful, false if level is out of range
   */
  public async changeMistLevel(mistLevel: number): Promise<boolean> {
    if (mistLevel > this.deviceType.mistLevels || mistLevel < 1) {
      return false;
    }

    this.client.log.info('Setting Mist Level to ' + mistLevel);

    // New models use different JSON keys
    const mistJson = this.formatPayload(
      { virtualLevel: mistLevel, levelType: 'mist', id: 0 },
      { level: mistLevel, type: 'mist', id: 0 },
    );

    const success = await this.client.sendCommand(
      this,
      BypassMethod.MIST_LEVEL,
      mistJson,
    );

    if (success) {
      this.acknowledge('mist');
      this._mistLevel = mistLevel;
    }

    return success;
  }

  /**
   * Changes the warm mist level.
   * Only available on devices with warm mist capability.
   * Validates the level is within device limits (0 to warmMistLevels).
   * Updates warmEnabled state based on level (0 = disabled, >0 = enabled).
   *
   * @param warmMistLevel - Warm mist level (0 to device-specific maximum, typically 3)
   * @returns true if successful, false if device doesn't support warm mist or level is out of range
   */
  public async changeWarmMistLevel(warmMistLevel: number): Promise<boolean> {
    if (!this.deviceType.warmMistLevels) {
      this.client.log.error(
        'Error: Attempted to set warm level on device without warmMistLevels field.',
      );
      return false;
    }

    if (warmMistLevel > this.deviceType.warmMistLevels || warmMistLevel < 0) {
      return false;
    }

    this.client.log.info('Setting Warm Level to ' + warmMistLevel);

    // New-format devices (currently just LUH-A603S) use a distinct payload shape
    // for warm level: unlike cool mist, it is NOT a virtualLevel/setVirtualLevel
    // command.
    const warmJson = this.formatPayload(
      {
        levelIdx: 0,
        levelType: 'warm',
        mistLevel: 0,
        warmLevel: warmMistLevel,
      },
      { level: warmMistLevel, type: 'warm', id: 0 },
    );

    const success = await this.client.sendCommand(
      this,
      BypassMethod.LEVEL,
      warmJson,
    );

    if (success) {
      this.acknowledge('warm');
      this._warmLevel = warmMistLevel;
      if (this._warmLevel == 0) {
        this._warmEnabled = false;
      } else {
        this._warmEnabled = true;
      }
    }

    return success;
  }

  /**
   * Sets the RGB night light status and brightness.
   * Only for RGB-capable devices. Calculates RGB color values proportionally
   * when brightness changes to maintain color appearance.
   *
   * @param action - Light action: 'on' or 'off'
   * @param brightness - Brightness level (0-100)
   * @returns true if successful, false otherwise
   */
  public async setLightStatus(
    action: string,
    brightness: number,
  ): Promise<boolean> {
    // Get the current RGB values and brightness %
    const red = this._red;
    const green = this._green;
    const blue = this._blue;
    const currentBrightness = this._brightnessLevel;
    let newRed: number | undefined;
    let newGreen: number | undefined;
    let newBlue: number | undefined;

    // If we're changing brightness, calculate the RGB values to adjust to
    if (brightness !== this._brightnessLevel) {
      newRed = Math.round(red * (brightness / currentBrightness));
      newGreen = Math.round(green * (brightness / currentBrightness));
      newBlue = Math.round(blue * (brightness / currentBrightness));
    }

    const lightJson = {
      action: action,
      speed: this._lightSpeed,
      red: newRed || this._red,
      green: newGreen || this._green,
      blue: newBlue || this._blue,
      brightness: brightness,
      colorMode: this._colorMode,
      colorSliderLocation: this._colorSliderLocation,
    };
    this.client.log.debug(
      'Setting Night Light Status to ' + JSON.stringify(lightJson),
    );

    const success = await this.client.sendCommand(
      this,
      BypassMethod.LIGHT_STATUS,
      lightJson,
    );

    if (success) {
      this.acknowledge('light');
      this._brightnessLevel = brightness;
      this._blue = newBlue || this._blue;
      this._green = newGreen || this._green;
      this._red = newRed || this._red;
      this._lightOn = action;
    }

    return success;
  }

  /**
   * The only entry point for a status read. A forced verification bypasses the
   * local cache, but still shares the device lock and the account quota.
   * Failed reads leave the last useful measurements available to HomeKit.
   */
  public async updateInfo(force = false): Promise<void> {
    return this.lock.acquire('update-info', async () => {
      const started = Date.now();
      if (!force && started - this.lastRefreshAt < timing.minimumRefreshGap)
        return;
      try {
        const data = await this.client.getDeviceInfo(this);
        if (
          data === null &&
          this.client.config.options?.showOffWhenDisconnected
        ) {
          this.offline = true;
          this.invalidate();
          this.failures++;
          if (started >= (this.protectedUntil.get('power') ?? 0))
            this.resetStateToOff();
          return;
        }
        const status = data?.result?.result;
        if (!status) throw new Error('Missing status');
        this.applyStatus(status, started);
      } catch (error) {
        this.failures++;
        this.invalidate();
        const reason = error instanceof Error ? error.message : 'request error';
        this.client.log.error(
          `Status refresh failed, retaining readings: ${reason}`,
        );
      } finally {
        const now = Date.now();
        const age = this.lastRefreshAt ? now - this.lastRefreshAt : 'unknown';
        this.client.log.debug(
          `Status refresh ms=${now - started} failures=${this.failures} ageMs=${age}`,
        );
      }
    });
  }

  /** Power determines which parts of a partial response are meaningful. */
  private applyStatus(status: DeviceResult, started: number) {
    const modern = isNewFormatDevice(this.model);
    const power = readSwitch(modern ? status.powerSwitch : status.enabled);
    if (power === undefined) throw new Error('Missing power status');
    this.recordSuccessfulRefresh();
    this.applyPersistentStatus(status, modern, started);

    // Do not combine a pre-command power snapshot with dependent controls.
    if (this.accept('power', started)) this._isOn = power;
    else if (power !== this._isOn) return;
    const mode = modern ? status.workMode : status.mode;
    if (
      Object.values(Mode).includes(mode as Mode) &&
      this.accept('mode', started)
    )
      this._mode = mode as Mode;
    const reached = readSwitch(
      modern ? status.autoStopState : status.automatic_stop_reach_target,
    );
    if (reached !== undefined) this._targetReached = reached;
    if (!power) {
      this.resetStateToOff();
      return;
    }

    const display = readSwitch(modern ? status.screenSwitch : status.display);
    if (display !== undefined && this.accept('display', started))
      this._displayOn = display;
    this.applyMistStatus(status, modern, started);
    this.applyWarmStatus(status, modern, started);
    this.applyLightStatus(status, started);
  }

  private recordSuccessfulRefresh() {
    if (this.failures)
      this.client.log.info(
        'VeSync status refresh recovered after ' +
          this.failures +
          ' failed attempts',
      );
    else if (!this.lastRefreshAt)
      this.client.log.debug('Initial status refresh succeeded');
    this.offline = false;
    this.lastRefreshAt = Date.now();
    this.failures = 0;
  }

  /** Sensor readings and retained preferences remain useful while power is off. */
  private applyPersistentStatus(
    status: DeviceResult,
    modern: boolean,
    started: number,
  ) {
    if (inRange(status.humidity)) this._humidityLevel = status.humidity;
    const target = modern
      ? status.targetHumidity
      : status.configuration?.auto_target_humidity;
    if (inRange(target) && target > 0 && this.accept('target', started))
      this._targetHumidity = target;
    const water = readSwitch(
      modern ? status.waterLacksState : status.water_lacks,
    );
    if (water !== undefined) this._waterLacks = water;
    if (inRange(status.filterLifePercent))
      this._filterLife = status.filterLifePercent;
    const lock = readSwitch(status.childLockSwitch);
    if (lock !== undefined && this.accept('childLock', started))
      this._childLock = lock;
    const drying = readSwitch(status.dryingMode?.autoDryingSwitch);
    if (drying !== undefined && this.accept('drying', started))
      this._autoDrying = drying;
  }

  /** The LV600S uses mist_virtual_level. Newer models use virtualLevel. */
  private applyMistStatus(
    status: DeviceResult,
    modern: boolean,
    started: number,
  ) {
    const mist = modern ? status.virtualLevel : status.mist_virtual_level;
    if (
      inRange(mist, this.deviceType.mistLevels) &&
      Number.isInteger(mist) &&
      this.accept('mist', started)
    )
      this._mistLevel = mist;
  }

  /** Update independent fields, but only trust a complete pair to skip a write. */
  private applyWarmStatus(
    status: DeviceResult,
    modern: boolean,
    started: number,
  ) {
    const warm = modern ? status.warmLevel : status.warm_level;
    const enabled = readSwitch(modern ? status.warmPower : status.warm_enabled);
    if (started >= (this.protectedUntil.get('warm') ?? 0)) {
      const levelValid =
        inRange(warm, this.deviceType.warmMistLevels ?? 0) &&
        Number.isInteger(warm);
      if (levelValid) this._warmLevel = warm;
      if (enabled !== undefined) this._warmEnabled = enabled;
      if (levelValid && enabled !== undefined) this.accept('warm', started);
    }
  }

  /** RGB and brightness-only payloads can omit any unchanged channel. */
  private applyLightStatus(status: DeviceResult, started: number) {
    const light = status.rgbNightLight;
    const brightness = status.night_light_brightness ?? light?.brightness;
    if (started >= (this.protectedUntil.get('light') ?? 0)) {
      if (inRange(brightness)) this._brightnessLevel = brightness;
      if (light?.action === 'on' || light?.action === 'off')
        this._lightOn = light.action;
      if (inRange(light?.blue, 255)) this._blue = light.blue;
      if (inRange(light?.red, 255)) this._red = light.red;
      if (inRange(light?.green, 255)) this._green = light.green;
      if (typeof light?.colorMode === 'string')
        this._colorMode = light.colorMode;
      if (inRange(light?.speed)) this._lightSpeed = light.speed;
      if (inRange(light?.colorSliderLocation, 360))
        this._colorSliderLocation = light.colorSliderLocation;
    }
  }

  /**
   * Factory method to create a VeSyncFan instance from VeSync API response data.
   * Used during device discovery to instantiate devices from the device list.
   *
   * @param client - The VeSync client instance for API communication
   * @returns A function that takes device data and returns a VeSyncFan instance
   */
  public static readonly fromResponse =
    (client: VeSync) =>
    ({
      deviceName,
      mode,
      deviceStatus,
      mistLevel,
      warmLevel,
      warmEnabled,
      brightnessLevel,
      humidity,
      targetHumidity,
      targetReached,
      lightOn,
      lightSpeed,
      red,
      blue,
      green,
      colorMode,
      colorSliderLocation,
      configModule,
      cid,
      deviceRegion,
      deviceType,
      macID,
      uuid,
    }: DeviceListItem) =>
      new VeSyncFan(
        client,
        deviceName,
        mode,
        deviceStatus,
        mistLevel,
        warmLevel,
        warmEnabled,
        brightnessLevel,
        humidity,
        targetHumidity,
        targetReached,
        lightOn,
        lightSpeed,
        red,
        blue,
        green,
        colorMode,
        colorSliderLocation,
        configModule,
        cid,
        deviceRegion,
        deviceType,
        macID,
        uuid,
      );
}
