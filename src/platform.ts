import { timing } from './utils/timing';
import {
  DynamicPlatformPlugin,
  PlatformAccessory,
  PlatformConfig,
  Characteristic,
  Service,
  Logger,
  API,
  UnknownContext,
} from 'homebridge';
import * as path from 'node:path';

import { PLATFORM_NAME, PLUGIN_NAME } from './settings';
import VeSyncAccessory from './VeSyncAccessory';
import VeSyncFan from './api/VeSyncFan';
import DebugMode from './debugMode';
import VeSync from './api/VeSync';

export interface VeSyncContext {
  name: string;
}

export type VeSyncPlatformAccessory = PlatformAccessory<VeSyncContext>;

/**
 * Platform class that manages the Levoit Humidifiers Homebridge plugin.
 * Handles device discovery, accessory registration, and lifecycle management.
 */
export default class Platform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  /** Cached accessories loaded from Homebridge's persistent storage */
  public readonly cachedAccessories: VeSyncPlatformAccessory[] = [];

  /** Currently registered and active device accessories */
  public readonly registeredDevices: VeSyncAccessory[] = [];

  public readonly debugger: DebugMode;
  private readonly client: VeSync;
  private retry?: NodeJS.Timeout;
  private stopped = false;
  // Inventory failures affect the account. A single device failure should
  // retry only that UUID without registering healthy devices a second time.
  private readonly retries = new Map<string, NodeJS.Timeout>();

  constructor(
    public readonly log: Logger,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    // Assigned in the constructor body (not as field initializers) since
    // field initializers run before parameter properties like `api` are
    // assigned under native ES2022 class field semantics.
    this.Service = this.api.hap.Service;
    this.Characteristic = this.api.hap.Characteristic;

    const { email, password } = this.config ?? {};
    // Support backwards compatibility: check top-level first, then options
    const enableDebugMode =
      (this.config as { enableDebugMode?: boolean }).enableDebugMode ??
      this.config.options?.enableDebugMode ??
      false;

    this.debugger = new DebugMode(!!enableDebugMode, this.log);
    this.debugger.debug('[PLATFORM]', 'Debug mode enabled');

    const storagePath = this.api.user.storagePath();
    const defaultSessionPath = path.join(
      storagePath,
      'homebridge-levoit-humidifiers.session.json',
    );
    const sessionPath = this.config.options?.sessionPath || defaultSessionPath;
    this.debugger.debug('[PLATFORM]', `Using sessionPath=${sessionPath}`);

    this.client = new VeSync(
      email,
      password,
      this.config,
      this.debugger,
      log,
      sessionPath,
    );

    this.api.on('shutdown', () => {
      this.stopped = true;
      for (const timer of this.retries.values()) clearTimeout(timer);
      clearTimeout(this.retry);
      for (const accessory of this.registeredDevices) accessory.stopPolling();
    });
    this.api.on('didFinishLaunching', () => {
      this.discoverDevices();
    });
  }

  /**
   * Called by Homebridge when it loads cached accessories from persistent storage.
   * These accessories will be restored if they're still present during device discovery.
   */
  configureAccessory(accessory: PlatformAccessory<UnknownContext>) {
    this.log.info('Loading accessory from cache:', accessory.displayName);
    // Older caches serialized the entire device, including its authenticated
    // client. Scrub that reference before discovery, even if login later fails.
    const legacy = 'device' in accessory.context;
    accessory.context = { name: accessory.displayName };
    if (legacy) this.api.updatePlatformAccessories([accessory]);
    this.cachedAccessories.push(accessory as VeSyncPlatformAccessory);
  }

  /**
   * Discovers and loads all Levoit humidifier devices from VeSync.
   * Called automatically when Homebridge finishes launching.
   *
   * Process:
   * 1. Validates credentials
   * 2. Authenticates with VeSync API
   * 3. Fetches device list
   * 4. Loads/restores each device as an accessory
   * 5. Removes accessories for devices that no longer exist
   */
  async discoverDevices() {
    clearTimeout(this.retry);
    const { email, password } = this.config ?? {};
    if (!email || !password) {
      this.log.error('The email and password are not correct!');
      return;
    }

    try {
      this.log.info('Connecting to the VeSync servers...');
      const ok = await this.client.startSession();

      if (!ok) throw new Error('VeSync login failed');

      this.log.info('Discovering devices...');

      // Fetch all devices from VeSync and load them as accessories
      const devices = await this.client.getDevices();
      await Promise.all(devices.map(this.loadDevice.bind(this)));

      // Inventory determines membership. A device that failed initialization
      // still exists and must keep its pairing until a successful retry.
      const discoveredUUIDs = new Set(devices.map((device) => device.uuid));

      // Remove accessories for devices that no longer exist
      this.checkOldDevices(discoveredUUIDs);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.log.error(
        'Discovery failed, retaining accessories for retry:',
        message,
      );
      if (this.stopped) return;
      this.retry = setTimeout(
        () => this.discoverDevices(),
        Math.max(timing.discoveryRetry, this.client.quotaDelay || 0),
      );
      this.retry.unref();
    }
  }

  /**
   * Loads a single device as a Homebridge accessory.
   * Either restores an existing cached accessory or creates a new one.
   *
   * @param device The VeSync device to load
   */
  private async loadDevice(device: VeSyncFan) {
    let instance: VeSyncAccessory | undefined;
    if (
      this.stopped ||
      this.registeredDevices.some((a) => a.UUID === device.uuid)
    )
      return;
    try {
      // Update device info to get current state
      await device.updateInfo();
      if (this.stopped) return;
      if (device.failureCount && !device.explicitlyOffline)
        throw new Error('No initial device status');
      const { uuid, name } = device;

      // Check if this device was previously cached
      const existingAccessory = this.cachedAccessories.find(
        (accessory) => accessory.UUID === uuid,
      );

      if (existingAccessory) {
        // Restore existing accessory from cache
        this.log.info(
          'Restoring existing accessory from cache:',
          existingAccessory.displayName,
        );

        existingAccessory.context = { name };

        // Create VeSyncAccessory instance (starts background polling)
        instance = new VeSyncAccessory(this, existingAccessory, device);
        this.api.updatePlatformAccessories([existingAccessory]);
        this.registeredDevices.push(instance);

        return;
      }

      // Create new accessory for newly discovered device
      this.log.info('Adding new accessory:', name);
      const accessory = new this.api.platformAccessory<VeSyncContext>(
        name,
        uuid,
      );
      accessory.context = { name };

      // Create VeSyncAccessory instance (starts background polling) and register with Homebridge
      instance = new VeSyncAccessory(this, accessory, device);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
        accessory,
      ]);
      this.registeredDevices.push(instance);
    } catch (error: unknown) {
      // Construction starts polling before registration. Release the timer if
      // Homebridge rejects registration so the retry has a single owner.
      instance?.stopPolling();
      if (!this.stopped && !this.retries.has(device.uuid)) {
        const timer = setTimeout(
          () => {
            this.retries.delete(device.uuid);
            void this.loadDevice(device);
          },
          Math.max(timing.deviceRetry, this.client.quotaDelay || 0),
        );
        timer.unref();
        this.retries.set(device.uuid, timer);
      }
      const message = error instanceof Error ? error.message : String(error);
      this.log.error('Device initialization failed, retry scheduled', message);
      return null;
    }
  }

  /**
   * Removes accessories for devices that no longer exist.
   * Compares cached accessories against currently registered devices
   * and unregisters any that are no longer present.
   *
   * @param discoveredUUIDs - UUIDs returned by the complete, validated inventory
   */
  private checkOldDevices(discoveredUUIDs: Set<string>) {
    [...this.cachedAccessories].forEach((accessory) => {
      const exists = discoveredUUIDs.has(accessory.UUID);

      if (!exists) {
        this.log.info('Removing accessory:', accessory.displayName);
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
          accessory,
        ]);
        const index = this.cachedAccessories.indexOf(accessory);
        if (index > -1) {
          this.cachedAccessories.splice(index, 1);
        }
      }
    });
  }
}
