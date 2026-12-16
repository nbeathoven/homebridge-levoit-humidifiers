import LightState from '../characteristics/LightState';
import LightBrightness from '../characteristics/LightBrightness';
import { toLevel, toPercent } from '../utils/levels';
import Mist from '../characteristics/MistLevel';
import Warm from '../characteristics/WarmMistLevel';
import Active from '../characteristics/Active';
import { boundedWrite, writeSignal } from '../utils/write';
import Platform from '../platform';
import type { AxiosInstance } from 'axios';

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Logger, PlatformConfig } from 'homebridge';

import VeSync, { BypassMethod, DeviceInfoResponse } from './VeSync';
import VeSyncFan, { DeviceListItem, Mode } from './VeSyncFan';
import DebugMode from '../debugMode';

/**
 * Tests for VeSyncFan's command-building logic: the exact JSON payload
 * shape and bypass method sent for each device generation. This is the
 * area of the codebase most prone to silent regressions - VeSync's API
 * accepts nearly any payload shape with a 200/code:0 response even when
 * the device ignores it, so a wrong field name here fails silently in
 * production and only surfaces as a user bug report weeks later.
 */

const NOOP_LOGGER: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
  log: () => undefined,
} as unknown as Logger;

function createClient(configOverrides: Partial<PlatformConfig> = {}): VeSync {
  const config = {
    options: {},
    ...configOverrides,
  } as PlatformConfig;
  const debugMode = new DebugMode(false, NOOP_LOGGER);
  return new VeSync(
    'test@example.com',
    'password',
    config,
    debugMode,
    NOOP_LOGGER,
  );
}

interface CapturedCommand {
  method: BypassMethod;
  body: Record<string, unknown>;
}

/** Replaces VeSync.sendCommand with a spy and returns the calls it captures. */
function stubSendCommand(
  client: VeSync,
  result = true,
): { calls: CapturedCommand[] } {
  const calls: CapturedCommand[] = [];
  (client as unknown as { sendCommand: VeSync['sendCommand'] }).sendCommand =
    async (_fan, method, body = {}) => {
      calls.push({ method, body });
      return result;
    };
  return { calls };
}

/** Replaces VeSync.getDeviceInfo with a spy that resolves to the given response. */
function stubGetDeviceInfo(
  client: VeSync,
  response: DeviceInfoResponse | null,
): void {
  (
    client as unknown as { getDeviceInfo: VeSync['getDeviceInfo'] }
  ).getDeviceInfo = async () => response;
}

function deviceListFixture(
  overrides: Partial<DeviceListItem> = {},
): DeviceListItem {
  return {
    deviceName: 'Test Device',
    mode: Mode.Manual,
    deviceStatus: true,
    mistLevel: 0,
    warmLevel: 0,
    warmEnabled: false,
    brightnessLevel: 0,
    humidity: 50,
    targetHumidity: 55,
    targetReached: false,
    lightOn: 'off',
    lightSpeed: 0,
    red: 255,
    blue: 255,
    green: 255,
    colorMode: 'white',
    colorSliderLocation: 0,
    configModule: 'test-config-module',
    cid: 'test-cid',
    deviceRegion: 'US',
    deviceType: 'LUH-A601S-WUSB',
    macID: 'AA:BB:CC:DD:EE:FF',
    uuid: 'test-uuid',
    type: 'wifi-air',
    ...overrides,
  };
}

function createFan(
  client: VeSync,
  deviceType: string,
  overrides: Partial<DeviceListItem> = {},
): VeSyncFan {
  return VeSyncFan.fromResponse(client)(
    deviceListFixture({ deviceType, ...overrides }),
  );
}

// Representative model prefixes for each format/family under test.
const CLASSIC_300S = 'LUH-A601S-WUSB'; // old format, no warm mist
const LV600S_OLD = 'LUH-A602S-WUS'; // old format, has warm mist
const LV600S_NEW = 'LUH-A603S-WUS'; // new format, has warm mist
const SUPERIOR_6000S = 'LEH-S601S-WUS'; // new format, AutoPro, no warm mist
const NEOCLASSIC_450S = 'LUH-N451S-WUS'; // new format, no warm mist
const SPROUT = 'LEH-B381S-WUS'; // new format, AutoPro-only (no separate Humidity mode)
const SUPERIOR_STUDIO_450S = 'LEH-S451S-WUS'; // new format, AutoPro-only, virtualLevel 1-34

describe('VeSyncFan.setPower', () => {
  it('sends the old-format payload for pre-A603S devices', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, LV600S_OLD);

    await fan.setPower(true);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, BypassMethod.SWITCH);
    assert.deepEqual(calls[0].body, { enabled: true, id: 0 });
  });

  it('sends the new-format payload for new-format devices', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, LV600S_NEW);

    await fan.setPower(false);

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body, { powerSwitch: 0, id: 0 });
  });

  it('retains targetHumidity across power-off instead of zeroing it', async () => {
    const client = createClient();
    stubSendCommand(client);
    const fan = createFan(client, CLASSIC_300S, { targetHumidity: 62 });

    await fan.setPower(false);

    assert.equal(
      fan.targetHumidity,
      62,
      'targetHumidity should be retained so HomeKit does not flash 0%',
    );
  });

  it('restores the last known targetHumidity when turning back on from a zeroed state', async () => {
    const client = createClient();
    stubSendCommand(client);
    // Start already off with a retained target from a prior power-off.
    const fan = createFan(client, CLASSIC_300S, { targetHumidity: 62 });
    await fan.setPower(false);
    // Simulate a fresh poll reporting the device as off with humidity zeroed,
    // which is how a real restart/poll cycle could observe it.
    await fan.setPower(true);

    assert.equal(fan.targetHumidity, 62);
  });
});

describe('VeSyncFan.setTargetHumidity', () => {
  it('sends the old-format payload', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, CLASSIC_300S);

    await fan.setTargetHumidity(50);

    assert.equal(calls[0].method, BypassMethod.HUMIDITY);
    assert.deepEqual(calls[0].body, { target_humidity: 50, id: 0 });
  });

  it('sends the new-format payload', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, NEOCLASSIC_450S);

    await fan.setTargetHumidity(50);

    assert.deepEqual(calls[0].body, { targetHumidity: 50, id: 0 });
  });
});

describe('VeSyncFan.changeMode', () => {
  it('confirms Humidity using the legacy LUH-A602S mode field', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, LV600S_OLD, { mode: Mode.Manual });

    stubGetDeviceInfo(client, { result: { result: { mode: 'humidity' } } });
    await fan.changeMode(Mode.Auto);

    assert.equal(calls[0].method, BypassMethod.MODE);
    assert.deepEqual(calls[0].body, { mode: 'humidity' });
    assert.equal(fan.mode, Mode.Humidity);
  });

  it('remaps Auto to Humidity for the new-format LUH-A603S', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, LV600S_NEW, { mode: Mode.Manual });

    stubGetDeviceInfo(client, { result: { result: { workMode: 'humidity' } } });
    await fan.changeMode(Mode.Auto);

    assert.deepEqual(calls[0].body, { workMode: 'humidity' });
    assert.equal(fan.mode, Mode.Humidity);
  });

  it('remaps Auto to AutoPro for AutoPro-capable devices', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, SUPERIOR_6000S, { mode: Mode.Manual });

    await fan.changeMode(Mode.Auto);

    assert.deepEqual(calls[0].body, { workMode: 'autoPro' });
    assert.equal(fan.mode, Mode.AutoPro);
  });

  it('remaps Auto to AutoPro for Sprout, which has no separate Humidity mode', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, SPROUT, { mode: Mode.Manual });

    await fan.changeMode(Mode.Auto);

    assert.deepEqual(calls[0].body, { workMode: 'autoPro' });
    assert.equal(fan.mode, Mode.AutoPro);
  });

  it('remaps Auto to AutoPro for Superior Studio 450S', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, SUPERIOR_STUDIO_450S, { mode: Mode.Manual });

    await fan.changeMode(Mode.Auto);

    assert.deepEqual(calls[0].body, { workMode: 'autoPro' });
    assert.equal(fan.mode, Mode.AutoPro);
  });

  it('skips the API call when already in the requested mode', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, CLASSIC_300S, { mode: Mode.Sleep });

    stubGetDeviceInfo(client, {
      result: { result: { enabled: true, mode: 'sleep' } },
    });
    await fan.updateInfo();
    const success = await fan.changeMode(Mode.Sleep);

    assert.equal(success, true);
    assert.equal(calls.length, 0);
  });
});

describe('VeSyncFan.changeMistLevel', () => {
  it('rejects a level above the device maximum without calling the API', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, CLASSIC_300S); // mistLevels: 9

    const success = await fan.changeMistLevel(10);

    assert.equal(success, false);
    assert.equal(calls.length, 0);
  });

  it('rejects level 0 (use setPower(false) to turn off instead)', async () => {
    const client = createClient();
    stubSendCommand(client);
    const fan = createFan(client, CLASSIC_300S);

    assert.equal(await fan.changeMistLevel(0), false);
  });

  it('respects a device-specific lower max (Sprout only has 2 mist levels)', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, SPROUT);

    assert.equal(await fan.changeMistLevel(3), false);
    assert.equal(calls.length, 0);

    await fan.changeMistLevel(2);
    assert.equal(calls.length, 1);
  });

  it('sends the old-format payload', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, CLASSIC_300S);

    await fan.changeMistLevel(5);

    assert.equal(calls[0].method, BypassMethod.MIST_LEVEL);
    assert.deepEqual(calls[0].body, { level: 5, type: 'mist', id: 0 });
  });

  it('sends the new-format payload', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, LV600S_NEW);

    await fan.changeMistLevel(5);

    assert.deepEqual(calls[0].body, {
      virtualLevel: 5,
      levelType: 'mist',
      id: 0,
    });
  });
});

describe('VeSyncFan.changeChildLock', () => {
  it('rejects devices without child lock support', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, CLASSIC_300S);

    const success = await fan.changeChildLock(true);

    assert.equal(success, false);
    assert.equal(calls.length, 0);
  });

  it('sends the childLockSwitch payload for a supported device', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, SUPERIOR_6000S);

    await fan.changeChildLock(true);

    assert.equal(calls[0].method, BypassMethod.CHILD_LOCK);
    assert.deepEqual(calls[0].body, { childLockSwitch: 1 });
    assert.equal(fan.childLock, true);

    await fan.changeChildLock(false);
    assert.deepEqual(calls[1].body, { childLockSwitch: 0 });
    assert.equal(fan.childLock, false);
  });

  it('is supported on Sprout as well as Superior 6000S', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, SPROUT);

    const success = await fan.changeChildLock(true);

    assert.equal(success, true);
    assert.deepEqual(calls[0].body, { childLockSwitch: 1 });
  });
});

describe('VeSyncFan.changeAutoDrying', () => {
  it('rejects devices without drying mode support', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, CLASSIC_300S);

    const success = await fan.changeAutoDrying(true);

    assert.equal(success, false);
    assert.equal(calls.length, 0);
  });

  it('sends the autoDryingSwitch payload for a supported device', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, SUPERIOR_6000S);

    await fan.changeAutoDrying(true);

    assert.equal(calls[0].method, BypassMethod.DRYING_MODE);
    assert.deepEqual(calls[0].body, { autoDryingSwitch: 1 });
    assert.equal(fan.autoDrying, true);

    await fan.changeAutoDrying(false);
    assert.deepEqual(calls[1].body, { autoDryingSwitch: 0 });
    assert.equal(fan.autoDrying, false);
  });

  it('is supported on Sprout and Superior Studio 450S', async () => {
    for (const model of [SPROUT, SUPERIOR_STUDIO_450S]) {
      const client = createClient();
      const { calls } = stubSendCommand(client);
      const fan = createFan(client, model);

      assert.equal(await fan.changeAutoDrying(true), true, model);
      assert.deepEqual(calls[0].body, { autoDryingSwitch: 1 });
    }
  });
});

describe('VeSyncFan.changeWarmMistLevel', () => {
  it('rejects devices without warm mist support', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, CLASSIC_300S); // no warmMistLevels

    const success = await fan.changeWarmMistLevel(1);

    assert.equal(success, false);
    assert.equal(calls.length, 0);
  });

  it('rejects an out-of-range level', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, LV600S_OLD); // warmMistLevels: 3

    assert.equal(await fan.changeWarmMistLevel(4), false);
    assert.equal(calls.length, 0);
  });

  it('sends the old-format payload via setLevel', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, LV600S_OLD);

    await fan.changeWarmMistLevel(2);

    assert.equal(calls[0].method, BypassMethod.LEVEL);
    assert.deepEqual(calls[0].body, { level: 2, type: 'warm', id: 0 });
  });

  it('sends the corrected new-format payload for LUH-A603S (regression guard for #104)', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, LV600S_NEW);

    await fan.changeWarmMistLevel(2);

    // This is NOT a virtualLevel/setVirtualLevel command like cool mist.
    // Getting this wrong doesn't error, it just gets silently ignored by
    // the device.
    assert.equal(calls[0].method, BypassMethod.LEVEL);
    assert.deepEqual(calls[0].body, {
      levelIdx: 0,
      levelType: 'warm',
      mistLevel: 0,
      warmLevel: 2,
    });
  });

  it('updates warmEnabled based on the resulting level', async () => {
    const client = createClient();
    stubSendCommand(client);
    const fan = createFan(client, LV600S_OLD);

    await fan.changeWarmMistLevel(2);
    assert.equal(fan.warmEnabled, true);

    await fan.changeWarmMistLevel(0);
    assert.equal(fan.warmEnabled, false);
  });
});

describe('VeSyncFan.setDisplay', () => {
  it('sends the old-format payload', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, CLASSIC_300S);

    await fan.setDisplay(true);

    assert.deepEqual(calls[0].body, { state: true, id: 0 });
  });

  it('sends the new-format payload', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, NEOCLASSIC_450S);

    await fan.setDisplay(true);

    assert.deepEqual(calls[0].body, { screenSwitch: 1, id: 0 });
  });
});

describe('VeSyncFan.updateInfo', () => {
  it('reads warm mist state from camelCase keys for new-format devices (regression guard for #104)', async () => {
    const client = createClient();
    const fan = createFan(client, LV600S_NEW);
    stubGetDeviceInfo(client, {
      result: {
        result: {
          powerSwitch: 1,
          workMode: 'manual',
          targetHumidity: 55,
          humidity: 50,
          virtualLevel: 3,
          screenSwitch: true,
          autoStopState: false,
          // camelCase - what LUH-A603S actually returns
          warmLevel: 2,
          warmPower: true,
        },
      },
    });

    await fan.updateInfo();

    assert.equal(
      fan.warmLevel,
      2,
      'should read warmLevel, not fall back to 0 via the snake_case key',
    );
    assert.equal(fan.warmEnabled, true);
  });

  it('reads childLockSwitch for devices that support child lock', async () => {
    const client = createClient();
    const fan = createFan(client, SUPERIOR_6000S);
    stubGetDeviceInfo(client, {
      result: {
        result: {
          powerSwitch: 1,
          workMode: 'autoPro',
          targetHumidity: 55,
          humidity: 50,
          virtualLevel: 3,
          screenSwitch: true,
          autoStopState: false,
          childLockSwitch: true,
        },
      },
    });

    await fan.updateInfo();

    assert.equal(fan.childLock, true);
  });

  it('reads dryingMode.autoDryingSwitch for devices that support drying mode', async () => {
    const client = createClient();
    const fan = createFan(client, SPROUT);
    stubGetDeviceInfo(client, {
      result: {
        result: {
          powerSwitch: 0,
          workMode: 'autoPro',
          targetHumidity: 55,
          humidity: 50,
          virtualLevel: 1,
          screenSwitch: false,
          autoStopState: false,
          dryingMode: {
            autoDryingSwitch: 1,
            dryingState: 1,
            dryingLevel: 1,
            dryingRemain: 3600,
          },
        },
      },
    });

    await fan.updateInfo();

    assert.equal(fan.autoDrying, true);
  });

  it('reads warm mist state from snake_case keys for old-format devices', async () => {
    const client = createClient();
    const fan = createFan(client, LV600S_OLD);
    stubGetDeviceInfo(client, {
      result: {
        result: {
          enabled: true,
          mode: 'manual',
          humidity: 50,
          mist_virtual_level: 3,
          display: true,
          automatic_stop_reach_target: false,
          configuration: { auto_target_humidity: 55 },
          warm_level: 1,
          warm_enabled: true,
        },
      },
    });

    await fan.updateInfo();

    assert.equal(fan.warmLevel, 1);
    assert.equal(fan.warmEnabled, true);
  });

  it('does not misread new-format camelCase warm keys as the old-format fields', async () => {
    const client = createClient();
    const fan = createFan(client, LV600S_OLD, {
      warmLevel: 3,
      warmEnabled: true,
    });
    // An old-format device response should never contain warmLevel/warmPower,
    // but if it somehow did, the old-format branch must ignore them.
    stubGetDeviceInfo(client, {
      result: {
        result: {
          enabled: true,
          mode: 'manual',
          humidity: 50,
          mist_virtual_level: 3,
          display: true,
          automatic_stop_reach_target: false,
          configuration: { auto_target_humidity: 55 },
          warmLevel: 99,
          warmPower: true,
        },
      },
    });

    await fan.updateInfo();

    // Missing old-format fields preserve the previous reading.
    assert.equal(fan.warmLevel, 3);
    assert.equal(fan.warmEnabled, true);
  });
});

describe('Superior Studio 450S mist levels (#121)', () => {
  it('uses the 1-34 virtualLevel range reported as maxFanLevel', async () => {
    const client = createClient();
    const { calls } = stubSendCommand(client);
    const fan = createFan(client, SUPERIOR_STUDIO_450S);

    assert.equal(fan.deviceType.mistLevels, 34);
    assert.equal(await fan.changeMistLevel(35), false);
    await fan.changeMistLevel(34);
    assert.equal(calls[0].body.virtualLevel, 34);
  });
});

describe('Superior Studio 450S device type', () => {
  it('supports child lock and a 30-80% humidity range', () => {
    const fan = createFan(createClient(), SUPERIOR_STUDIO_450S);
    assert.equal(fan.deviceType.hasChildLock, true);
    assert.equal(fan.deviceType.minHumidityLevel, 30);
    assert.equal(fan.deviceType.maxHumidityLevel, 80);
  });
});

describe('VeSyncFan.isHumidifying', () => {
  const statusWith = (workMode: string, autoStopState = false) => ({
    result: {
      result: { powerSwitch: 1, workMode, virtualLevel: 10, autoStopState },
    },
  });

  for (const [mode, expected] of [
    ['autoPro', true],
    ['sleep', true],
    ['manual', false],
    ['fan', false],
  ] as const) {
    it(`is ${expected} in ${mode} mode`, async () => {
      const client = createClient();
      const fan = createFan(client, SUPERIOR_STUDIO_450S);
      stubGetDeviceInfo(client, statusWith(mode));
      await fan.updateInfo();
      assert.equal(fan.isHumidifying, expected);
    });
  }

  it('is false once the target humidity is reached', async () => {
    const client = createClient();
    const fan = createFan(client, SUPERIOR_STUDIO_450S);
    stubGetDeviceInfo(client, statusWith('autoPro', true));
    await fan.updateInfo();
    assert.equal(fan.isHumidifying, false);
  });
});

describe('VeSyncFan.updateInfo water and filter status (#124)', () => {
  it('reads waterLacksState and filterLifePercent on new-format devices', async () => {
    const client = createClient();
    const fan = createFan(client, SUPERIOR_6000S);
    stubGetDeviceInfo(client, {
      result: {
        result: {
          powerSwitch: 1,
          workMode: 'manual',
          virtualLevel: 3,
          waterLacksState: 1,
          filterLifePercent: 8,
        },
      },
    });

    await fan.updateInfo();

    assert.equal(fan.waterLacks, true);
    assert.equal(fan.filterLife, 8);
  });

  it('reads water_lacks on old-format devices and leaves filterLife unset', async () => {
    const client = createClient();
    const fan = createFan(client, CLASSIC_300S);
    stubGetDeviceInfo(client, {
      result: {
        result: { enabled: true, mode: 'manual', water_lacks: true },
      },
    });

    await fan.updateInfo();

    assert.equal(fan.waterLacks, true);
    assert.equal(fan.filterLife, undefined);
  });
});

function control(fan: VeSyncFan, handler: typeof Mist, value: number) {
  return Promise.resolve(
    handler.set.call(
      { device: fan, updateAllCharacteristics() {} },
      value,
      undefined,
    ),
  );
}

describe('HomeKit write reliability', () => {
  it('coalesces the same slider while preserving independent mist and warm changes', async () => {
    const client = createClient();
    const fan = createFan(client, LV600S_OLD);
    stubGetDeviceInfo(client, {
      result: { result: { enabled: true, mode: Mode.Manual } },
    });
    await fan.updateInfo();
    const { calls } = stubSendCommand(client);
    await Promise.all([
      control(fan, Mist, 33),
      control(fan, Mist, 89),
      control(fan, Warm, 67),
    ]);
    assert.equal(fan.mistLevel, 8);
    assert.equal(fan.warmLevel, 2);
    assert.equal(calls.length, 2);
  });
  it('reserves off for zero on both sliders', async () => {
    const client = createClient();
    const fan = createFan(client, LV600S_OLD);
    stubGetDeviceInfo(client, {
      result: { result: { enabled: true, mode: Mode.Manual } },
    });
    await fan.updateInfo();
    stubSendCommand(client);
    await Promise.all([control(fan, Mist, 1), control(fan, Warm, 16)]);
    assert.equal(fan.mistLevel, 1);
    assert.equal(fan.warmLevel, 1);
    assert.equal(fan.isOn, true);
    await control(fan, Mist, 0);
    assert.equal(fan.isOn, false);
    assert.equal(fan.warmEnabled, false);
  });
  it('surfaces negative acknowledgments without fabricating an off state', async () => {
    const client = createClient({ options: { showOffWhenDisconnected: true } });
    const fan = createFan(client, LV600S_OLD);
    stubSendCommand(client, false);
    await assert.rejects(control(fan, Mist, 89), /rejected/);
    await assert.rejects(control(fan, Active, 0), /rejected/);
    assert.equal(fan.isOn, true);
  });
  it('cancels pending mist when the user switches off', async () => {
    const client = createClient();
    const fan = createFan(client, LV600S_OLD);
    const { calls } = stubSendCommand(client);
    const pending = control(fan, Mist, 89);
    await control(fan, Active, 0);
    await pending;
    assert.equal(calls.length, 1);
    assert.equal(fan.isOn, false);
  });
  it('aborts on the overall write deadline', async () => {
    let signal: AbortSignal | undefined;
    const set = boundedWrite(async () => {
      signal = writeSignal();
      await new Promise<void>((resolve) =>
        signal?.addEventListener('abort', () => resolve()),
      );
    }, 20);
    await assert.rejects(set(true, undefined), /deadline/);
    assert.ok(signal?.aborted);
  });
  it('retains readings on transient errors and clears warm state on confirmed offline', async () => {
    const client = createClient({ options: { showOffWhenDisconnected: true } });
    const fan = createFan(client, LV600S_OLD, {
      humidity: 49,
      mistLevel: 5,
      warmEnabled: true,
      warmLevel: 2,
    });
    client.getDeviceInfo = async () => {
      throw new Error('timeout');
    };
    await fan.updateInfo();
    assert.equal(fan.humidityLevel, 49);
    assert.equal(fan.mistLevel, 5);
    assert.equal(fan.isOn, true);
    stubGetDeviceInfo(client, null);
    await fan.updateInfo();
    assert.equal(fan.isOn, false);
    assert.equal(fan.warmEnabled, false);
    assert.equal(fan.humidityLevel, 49);
  });
});

describe('Cloud failures', () => {
  it('never removes cached accessories on unsuccessful discovery', async () => {
    const client = createClient();
    client.startSession = async () => true;
    let removed = 0;
    const platform = Object.assign(Object.create(Platform.prototype), {
      client,
      config: { email: 'test', password: 'test' },
      log: NOOP_LOGGER,
      cachedAccessories: [{ UUID: 'a' }, { UUID: 'b' }],
      api: {
        unregisterPlatformAccessories() {
          removed++;
        },
      },
    });
    for (const data of [
      { code: -1 },
      { code: -16906086 },
      { code: 0, result: {} },
      { code: 0, result: { list: [], total: 1 } },
      { code: 0, result: { list: [{}] } },
    ]) {
      Object.assign(client, {
        quotaUntil: 0,
        ensureValidToken: async () => {},
        api: { post: async () => ({ data }) },
      });
      await platform.discoverDevices();
      assert.equal(removed, 0);
      assert.ok(platform.retry);
      clearTimeout(platform.retry);
    }
    Object.assign(client, {
      quotaUntil: 0,
      api: { post: async () => ({ data: { code: 0, result: { list: [] } } }) },
    });
    await platform.discoverDevices();
    assert.equal(removed, 2);
  });
  for (const exhausted of [false, true]) {
    it(
      'refreshes HTTP 200 token errors once, retry exhausted = ' + exhausted,
      async () => {
        const client = createClient();
        const mock = client as unknown as {
          api: AxiosInstance;
          buildApiClient: () => void;
          token: string;
        };
        let count = 0;
        let refreshes = 0;
        Object.assign(client, {
          token: 'old',
          accountId: 'test',
          login: async () => {
            refreshes++;
            mock.token = 'new';
            return true;
          },
        });
        mock.buildApiClient();
        mock.api.defaults.adapter = async (config) => {
          count++;
          if (count === 2) {
            assert.equal(config.headers.tk, 'new');
            assert.equal(JSON.parse(config.data).token, 'new');
          }
          return {
            config,
            status: 200,
            statusText: 'OK',
            headers: {},
            data: { code: count === 1 || exhausted ? -11001022 : 0 },
          };
        };
        const request = mock.api.post('/mock', { token: 'old' });
        if (exhausted) await assert.rejects(request, /Token expired/);
        else assert.equal((await request).data.code, 0);
        assert.equal(count, 2);
        assert.equal(refreshes, 1);
      },
    );
  }
});

it('restores a legacy accessory with both percentage sliders and no persisted client', async () => {
  const runtime = '../../node_modules/homebridge/dist/api';
  const { HomebridgeAPI } = await import(runtime);
  const api = new HomebridgeAPI();
  const config = {
    platform: 'LevoitHumidifiers',
    email: 'test',
    password: 'test',
    options: {},
    accessories: { mist: true, warm_mist: true },
  };
  const platform = new Platform(NOOP_LOGGER, config, api);
  const uuid = api.hap.uuid.generate('mock');
  const accessory = new api.platformAccessory('Humidifier Test', uuid);
  accessory.context = { device: { client: { token: 'secret' } } };
  const { Service, Characteristic } = api.hap;
  let saves = 0;
  api.updatePlatformAccessories = () => {
    saves++;
    assert.equal('device' in accessory.context, false);
  };
  try {
    const sliders = ['Mist', 'Warm Mist'].map((name, i) => {
      const slider = accessory
        .addService(Service.Fan, name, name)
        .getCharacteristic(Characteristic.RotationSpeed);
      slider.setProps({
        maxValue: i ? 3 : 9,
        validValues: i ? [0, 1, 2, 3] : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
      });
      return slider;
    });
    const service = accessory.getService('Mist');
    for (let i = 0; i < 4; i++)
      service.addOptionalCharacteristic(Characteristic.ConfiguredName);
    service.setCharacteristic(Characteristic.ConfiguredName, 'My mist');
    platform.configureAccessory(accessory);
    const fan = createFan(createClient(), LV600S_OLD, { uuid });
    fan.updateInfo = async () => {};
    Object.assign(platform, {
      client: { startSession: async () => true, getDevices: async () => [fan] },
    });
    await platform.discoverDevices();
    assert.equal(platform.registeredDevices.length, 1);
    assert.deepEqual(accessory.context, { name: fan.name });
    assert.ok(saves >= 2);
    assert.equal(
      service.getCharacteristic(Characteristic.ConfiguredName).value,
      'My mist',
    );
    assert.equal(
      service.optionalCharacteristics.filter(
        (c: { UUID: string }) => c.UUID === Characteristic.ConfiguredName.UUID,
      ).length,
      1,
    );
    for (const slider of sliders) {
      assert.equal(slider.props.validValues, undefined);
      assert.equal(slider.props.maxValue, 100);
      for (const value of [11, 89])
        assert.equal(slider.validateUserInput(value), value);
    }
  } finally {
    for (const device of platform.registeredDevices) device.stopPolling();
  }
});

/**
 * Exercise real HAP callbacks against an in-memory accessory. Mock only the
 * VeSync transport so write ordering, HAP errors and value commits stay real.
 */
async function integrationFixture() {
  const runtime = '../../node_modules/homebridge/dist/api';
  const { HomebridgeAPI } = await import(runtime);
  const api = new HomebridgeAPI();
  const config = {
    platform: 'LevoitHumidifiers',
    email: 'mock',
    password: 'mock',
    options: {},
    accessories: { mist: true, warm_mist: true },
  };
  const platform = new Platform(NOOP_LOGGER, config, api);
  const uuid = api.hap.uuid.generate('integration');
  const a = new api.platformAccessory('Test', uuid);
  const C = api.hap.Characteristic;
  const client = createClient({ options: { showOffWhenDisconnected: true } });
  const device = createFan(client, LV600S_OLD, { uuid });
  const { calls } = stubSendCommand(client);
  stubGetDeviceInfo(client, {
    result: {
      result: {
        enabled: true,
        humidity: 46,
        mode: 'manual',
        mist_virtual_level: 5,
        warm_enabled: true,
        warm_level: 2,
        configuration: { auto_target_humidity: 50 },
      },
    },
  });
  platform.configureAccessory(a);
  Object.assign(platform, {
    client: {
      startSession: async () => true,
      getDevices: async () => [device],
    },
  });
  await platform.discoverDevices();
  const mist = a.getService('Mist'),
    warm = a.getService('Warm Mist');
  const bridge = platform.registeredDevices[0];
  return {
    device,
    client,
    calls,
    bridge,
    target: a
      .getService('Humidifier')
      .getCharacteristic(C.RelativeHumidityHumidifierThreshold),
    power: mist.getCharacteristic(C.On),
    speed: mist.getCharacteristic(C.RotationSpeed),
    heat: warm.getCharacteristic(C.On),
    ws: warm.getCharacteristic(C.RotationSpeed),
    current: a
      .getService('Humidifier')
      .getCharacteristic(C.CurrentHumidifierDehumidifierState),
  };
}

// Let the accessory publish normalized values after HAP commits the raw write.
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
describe('LV600S slider mode selection', () => {
  // Start with real HomeKit handlers and a simulated VeSync confirmation.
  // Keep level 5 in the cache to exercise the same-level transition.
  async function humidityFixture() {
    const f = await integrationFixture();
    try {
      stubGetDeviceInfo(f.client, {
        result: { result: { mode: Mode.Humidity, enabled: true } },
      });
      await f.target.handleSetRequest(57);
      await flush();
      assert.equal(f.device.mode, Mode.Humidity);
      assert.equal(f.device.targetHumidity, 57);
      f.calls.length = 0;
      return f;
    } catch (error) {
      f.bridge.stopPolling();
      throw error;
    }
  }

  for (const [percent, level] of [
    [44, 4],
    [56, 5],
  ]) {
    it(`confirms Manual before selecting mist level ${level} from level 5`, async () => {
      const f = await humidityFixture();
      try {
        f.client.getDeviceInfo = async () => {
          assert.deepEqual(f.calls, [
            { method: BypassMethod.MODE, body: { mode: 'manual' } },
          ]);
          return { result: { result: { mode: Mode.Manual, enabled: true } } };
        };
        await f.speed.handleSetRequest(percent);
        await flush();
        assert.equal(f.device.mode, Mode.Manual);
        assert.equal(f.speed.value, percent);
        assert.deepEqual(f.calls[1], {
          method: BypassMethod.MIST_LEVEL,
          body: { level, type: 'mist', id: 0 },
        });
      } finally {
        f.bridge.stopPolling();
      }
    });
  }

  it('withholds mist if Manual is acknowledged but never confirmed', async () => {
    const f = await humidityFixture();
    try {
      await assert.rejects(f.speed.handleSetRequest(44), (e) => e === -70402);
      await flush();
      assert.deepEqual(
        f.calls.map((call) => call.method),
        [BypassMethod.MODE],
      );
      assert.equal(f.device.mode, Mode.Humidity);
      assert.equal(f.speed.value, 56);
    } finally {
      f.bridge.stopPolling();
    }
  });

  for (const percent of [33, 0]) {
    it(`keeps humidity control and main power at warm mist ${percent}%`, async () => {
      const f = await humidityFixture();
      try {
        await f.ws.handleSetRequest(percent);
        await flush();
        assert.equal(f.device.isOn, true);
        assert.equal(f.device.mode, Mode.Humidity);
        assert.equal(f.ws.value, percent);
        assert.ok(f.calls.every((call) => call.method !== BypassMethod.MODE));
      } finally {
        f.bridge.stopPolling();
      }
    });
  }

  it('powers off directly when Mist goes to zero in humidity mode', async () => {
    const f = await humidityFixture();
    try {
      await f.speed.handleSetRequest(0);
      await flush();
      assert.equal(f.device.isOn, false);
      assert.deepEqual(
        f.calls.map((call) => call.method),
        [BypassMethod.SWITCH],
      );
    } finally {
      f.bridge.stopPolling();
    }
  });

  it('round trips all nine cool and three warm levels including off', () => {
    for (const max of [9, 3])
      for (let level = 0; level <= max; level++)
        assert.equal(toLevel(toPercent(level, max), max), level);
  });
});

describe('Homebridge HAP write integration', () => {
  it('waits for confirmed humidity mode and reuses it across slider writes', async () => {
    const f = await integrationFixture();
    try {
      let reads = 0;
      f.client.getDeviceInfo = async () => {
        // The first cloud response still describes the previous mode.
        assert.equal(f.calls.length, 1);
        return {
          result: { result: { mode: ++reads === 1 ? 'manual' : 'humidity' } },
        };
      };
      await f.target.handleSetRequest(56);
      await flush();
      assert.equal(f.target.value, 56);
      await f.target.handleSetRequest(55);
      await flush();
      assert.equal(f.target.value, 55);
      assert.equal(reads, 2);
      assert.deepEqual(f.calls, [
        { method: BypassMethod.MODE, body: { mode: 'humidity' } },
        { method: BypassMethod.HUMIDITY, body: { target_humidity: 56, id: 0 } },
        { method: BypassMethod.HUMIDITY, body: { target_humidity: 55, id: 0 } },
      ]);
    } finally {
      f.bridge.stopPolling();
    }
  });

  it('keeps the last target when an accepted mode command leaves the unit in Manual', async () => {
    const f = await integrationFixture();
    try {
      await assert.rejects(f.target.handleSetRequest(56), (e) => e === -70402);
      await flush();
      assert.equal(f.target.value, 50);
      assert.equal(f.device.mode, Mode.Manual);
      assert.deepEqual(
        f.calls.map((call) => call.method),
        [BypassMethod.MODE],
      );
    } finally {
      f.bridge.stopPolling();
    }
  });

  it('reports a nested device rejection without leaking response text', async () => {
    const client = createClient();
    const warnings: string[] = [];
    Object.assign(client, {
      log: {
        ...NOOP_LOGGER,
        warn: (message: string) => warnings.push(message),
      },
      ensureValidToken: async () => {},
      api: {
        put: async () => ({
          data: { code: 0, msg: 'private', result: { code: 11016000 } },
        }),
      },
    });
    const fan = createFan(client, LV600S_OLD);
    assert.equal(await fan.setTargetHumidity(56), false);
    assert.equal(fan.targetHumidity, 55);
    assert.deepEqual(warnings, [
      'VeSync rejected setTargetHumidity (cloud=0, device=11016000)',
    ]);
  });

  for (const isWarm of [true, false])
    for (const sliderFirst of [true, false]) {
      it(
        'acknowledges paired off writes once, warm=' +
          isWarm +
          ' sliderFirst=' +
          sliderFirst,
        async () => {
          const f = await integrationFixture();
          try {
            const speed = isWarm ? f.ws : f.speed;
            const power = isWarm ? f.heat : f.power;
            const slider = () => speed.handleSetRequest(0, undefined);
            const button = () => power.handleSetRequest(false, undefined);
            await Promise.all(
              sliderFirst ? [slider(), button()] : [button(), slider()],
            );
            await flush();
            assert.equal(f.calls.length, 1);
            assert.equal(power.value, false);
            assert.equal(speed.value, 0);
            if (!isWarm) assert.equal(f.current.value, 0);
          } finally {
            f.bridge.stopPolling();
          }
        },
      );
    }
  it('normalizes slider percentages after HAP commits raw input', async () => {
    const f = await integrationFixture();
    try {
      await Promise.all([
        f.speed.handleSetRequest(5),
        f.ws.handleSetRequest(10),
      ]);
      await flush();
      assert.equal(f.speed.value, 11);
      assert.equal(f.ws.value, 33);
    } finally {
      f.bridge.stopPolling();
    }
  });
  it('keeps heat off while main power is off', async () => {
    const f = await integrationFixture();
    try {
      await f.power.handleSetRequest(false);
      await Promise.all([
        f.heat.handleSetRequest(true),
        f.ws.handleSetRequest(67),
      ]);
      await flush();
      assert.equal(f.calls.length, 1);
      assert.equal(f.heat.value, false);
      assert.equal(f.ws.value, 0);
    } finally {
      f.bridge.stopPolling();
    }
  });
  it('publishes successful power-on when the second step fails', async () => {
    const f = await integrationFixture();
    try {
      await f.power.handleSetRequest(false);
      f.client.sendCommand = async (_, method) =>
        method === BypassMethod.SWITCH;
      await assert.rejects(f.speed.handleSetRequest(89), (e) => e === -70402);
      await flush();
      assert.equal(f.power.value, true);
      assert.equal(f.speed.value, 0);
    } finally {
      f.bridge.stopPolling();
    }
  });
  it('sends explicit off even if offline display already says off', async () => {
    const f = await integrationFixture();
    try {
      stubGetDeviceInfo(f.client, null);
      await f.device.updateInfo(true);
      await f.power.handleSetRequest(false);
      assert.equal(f.calls.length, 1);
    } finally {
      f.bridge.stopPolling();
    }
  });
});

describe('Status reconciliation', () => {
  it('protects a recent write, then respects external changes after grace', async () => {
    const client = createClient();
    const fan = createFan(client, LV600S_OLD);
    stubSendCommand(client);
    await fan.changeMistLevel(8);
    stubGetDeviceInfo(client, {
      result: {
        result: { enabled: true, mist_virtual_level: 5, humidity: 51 },
      },
    });
    await fan.updateInfo(true);
    assert.equal(fan.mistLevel, 8);
    assert.equal(fan.humidityLevel, 51);
    const clock = Date.now,
      start = Date.now();
    try {
      Date.now = () => start + 6000;
      await fan.updateInfo(true);
      assert.equal(fan.mistLevel, 5);
    } finally {
      Date.now = clock;
    }
  });
  it('preserves valid telemetry when fields are absent or invalid', async () => {
    const client = createClient(),
      fan = createFan(client, LV600S_OLD);
    stubGetDeviceInfo(client, {
      result: {
        result: {
          enabled: true,
          humidity: 49,
          warm_level: 2,
          warm_enabled: true,
          mist_virtual_level: 5,
          water_lacks: true,
          display: true,
        },
      },
    });
    await fan.updateInfo(true);
    stubGetDeviceInfo(client, {
      result: {
        result: { enabled: true, humidity: 200, mist_virtual_level: -1 },
      },
    });
    await fan.updateInfo(true);
    assert.deepEqual(
      [
        fan.humidityLevel,
        fan.warmLevel,
        fan.warmEnabled,
        fan.mistLevel,
        fan.waterLacks,
        fan.displayOn,
      ],
      [49, 2, true, 5, true, true],
    );
  });
  it('suppresses cloud calls during quota cooldown', async () => {
    const client = createClient();
    let calls = 0;
    Object.assign(client, {
      ensureValidToken: async () => {},
      api: {
        post: async () => {
          calls++;
          return { data: { code: -16906086 } };
        },
      },
    });
    await assert.rejects(client.getDevices(), /quota exceeded/);
    await assert.rejects(client.getDevices(), /cooldown/);
    assert.equal(calls, 1);
    assert.ok(client.quotaDelay > 0);
  });
  it('expires opaque tokens using a fixed issue time', () => {
    const c = createClient();
    Object.assign(c, {
      token: 'opaque',
      sessionStarted: Date.now() - 26 * 86400000,
    });
    assert.equal(
      (c as unknown as { isTokenValid(): boolean }).isTokenValid(),
      false,
    );
  });
});

describe('Scheduling and recovery', () => {
  it('prioritizes a write ahead of a waiting poll and gives polling a tighter timeout', async () => {
    const client = createClient(),
      fan = createFan(client, LV600S_OLD);
    const order: string[] = [];
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    Object.assign(client, {
      ensureValidToken: async () => {},
      api: {
        post: async (
          _path: string,
          _body: unknown,
          config: { timeout: number },
        ) => {
          assert.ok(config.timeout <= 2200);
          order.push('read');
          await blocked;
          return { data: { code: 0, result: { result: { enabled: true } } } };
        },
        put: async () => {
          order.push('command');
          return { data: { code: 0 } };
        },
      },
    });
    const first = client.getDeviceInfo(fan);
    const waiting = client.getDeviceInfo(fan);
    const action = fan.setPower(false);
    release();
    await Promise.all([first, waiting, action]);
    assert.deepEqual(order, ['read', 'command', 'read']);
  });
  it('backs off after errors, then returns to normal polling and schedules a post-write check', async () => {
    const f = await integrationFixture();
    // Inspect the scheduled delay without sleeping through a full polling cycle.
    const monitor = f.bridge as unknown as {
      nextDelay(): number;
      pollTimer: { _idleTimeout: number };
    };
    try {
      assert.equal(monitor.nextDelay(), 30000);
      f.client.getDeviceInfo = async () => {
        throw Error('mock timeout');
      };
      await f.device.updateInfo(true);
      assert.equal(monitor.nextDelay(), 60000);
      await f.device.updateInfo(true);
      assert.equal(monitor.nextDelay(), 120000);
      stubGetDeviceInfo(f.client, { result: { result: { enabled: true } } });
      await f.device.updateInfo(true);
      assert.equal(monitor.nextDelay(), 30000);
      await f.power.handleSetRequest(false);
      await flush();
      assert.equal(monitor.pollTimer._idleTimeout, 5500);
      assert.equal(monitor.nextDelay(), 60000);
    } finally {
      f.bridge.stopPolling();
    }
  });
  it('retries one failed accessory without loading the healthy one twice', async () => {
    const runtime = '../../node_modules/homebridge/dist/api';
    const { HomebridgeAPI } = await import(runtime);
    const api = new HomebridgeAPI();
    const platform = new Platform(
      NOOP_LOGGER,
      { platform: 'LevoitHumidifiers', email: 'dummy', password: 'dummy' },
      api,
    );
    const client = createClient();
    const fans = ['one', 'two'].map((name) => {
      const uuid = api.hap.uuid.generate(name);
      platform.configureAccessory(new api.platformAccessory(name, uuid));
      return createFan(client, LV600S_OLD, { uuid });
    });
    let failed = true;
    client.getDeviceInfo = async (fan) => {
      if (fan === fans[1] && failed) throw Error('simulated startup failure');
      return {
        result: {
          result: { enabled: true, humidity: 42, mist_virtual_level: 5 },
        },
      };
    };
    Object.assign(platform, {
      client: { startSession: async () => true, getDevices: async () => fans },
    });
    try {
      await platform.discoverDevices();
      assert.equal(platform.registeredDevices.length, 1);
      const timers = (
        platform as unknown as { retries: Map<string, NodeJS.Timeout> }
      ).retries;
      const timer = timers.get(fans[1].uuid)!;
      assert.ok(timer);
      failed = false;
      // Fire only this device’s retry without advancing other HAP timers.
      const retry = (timer as unknown as { _onTimeout: () => void })._onTimeout;
      clearTimeout(timer);
      retry();
      await flush();
      assert.equal(platform.registeredDevices.length, 2);
      assert.equal(timers.size, 0);
    } finally {
      api.emit('shutdown');
    }
  });
  it('reports an actual rejected off operation to both waiting callers', async () => {
    const f = await integrationFixture();
    try {
      const { calls } = stubSendCommand(f.client, false);
      const pair = await Promise.allSettled([
        f.speed.handleSetRequest(0),
        f.power.handleSetRequest(false),
      ]);
      assert.equal(calls.length, 1);
      assert.deepEqual(
        pair.map((r) => r.status === 'rejected' && r.reason),
        [-70402, -70402],
      );
      assert.equal(f.device.isOn, true);
    } finally {
      f.bridge.stopPolling();
    }
  });
});

describe('Night light switch compatibility', () => {
  for (const model of [CLASSIC_300S, 'LUH-D301S-WUSR']) {
    it('accepts boolean and numeric switch values for ' + model, async () => {
      const client = createClient();
      const device = createFan(client, model, {
        brightnessLevel: 0,
        lightOn: 'off',
      });
      const { calls } = stubSendCommand(client);
      const context = { device, updateAllCharacteristics() {} };
      for (const value of [true, false, 1, 0]) {
        await LightState.set.call(context, value, undefined);
        assert.equal(device.isLightOn, Boolean(value));
      }
      // A late slider callback must not reverse the preceding off command.
      await LightBrightness.set.call(context, 75, undefined);
      assert.equal(calls.length, 4);
      assert.equal(device.isLightOn, false);
    });
  }
});

it('round trips every mist step through the HomeKit percentage scale', () => {
  for (const steps of [2, 3, 9, 34]) {
    assert.equal(toLevel(1, steps), 1);
    for (let level = 0; level <= steps; level++) {
      assert.equal(toLevel(toPercent(level, steps), steps), level);
    }
  }
});
