# LV600S Homebridge build

Based on upstream v1.23.4. Use Node 22 or 24. Install dependencies with `npm install --ignore-scripts --no-package-lock`, then run `npm run lint && npm run build && npm test && npm pack`. The tests use mock devices. No VeSync credentials are required.

## Maintainer guide

Start with the boundary where the symptom appears. The HomeKit adapter publishes state, the device model reconciles readings, and the API client handles transport and authentication.

| Component | Responsibility | Rule to preserve |
| --- | --- | --- |
| [Platform](src/platform.ts) | Discovery, pairing and retry | Only a complete inventory can justify removing an accessory. Store only its name in the cache context. |
| [Accessory](src/VeSyncAccessory.ts) | HomeKit services, writes and polling | Serve reads from memory. Publish the device's normalized value after HomeKit commits the requested value. |
| [Characteristics](src/characteristics) | User intent and model-specific behavior | Mist zero means power off. Warm Mist zero disables only heat. |
| [Slider conversion](src/utils/levels.ts) | Percentages and device levels | Use the same rounding rule for reads and notifications. |
| [Slider timers](src/utils/debounce.ts) | Drag events and paired off requests | Each slider owns its timer. All waiting callers receive the final command outcome. |
| [Write queue](src/utils/write.ts) | Deadlines and device ordering | Keep each device's multi-step actions together. Never dispatch expired work. |
| [Device model](src/api/VeSyncFan.ts) | Confirmed state and incoming telemetry | Missing fields preserve prior readings. A fresh humidity measurement does not confirm a mist setting. |
| [VeSync client](src/api/VeSync.ts) | Session, request priority and account quota | Only replay a rejected authentication attempt once. A timeout leaves the command outcome uncertain. |
| [Timing](src/utils/timing.ts) | Shared timing values in milliseconds | Keep the verification poll outside the grace window and the write deadline inside Homebridge's timeout. |

### Trace a mist change

Moving Mist to 89% on an LV600S selects level 8. The slider timer combines the drag events. The device queue runs any required power and mode changes before sending level 8. An accepted command protects the setting against older cloud readings. HomeKit then receives 89%, and a later poll checks the device. If the power step succeeds and the level step fails, HomeKit receives the confirmed power state and the write error.

### Where to add tests

Use [the regression suite](src/api/VeSyncFan.spec.ts) to check device payloads and telemetry. For slider, ordering or notification bugs, use the Homebridge integration fixture. It exercises the real characteristic handlers against a simulated cloud, including the value Homebridge stores after a setter resolves. Test both orders of paired events and include a failure path.

## LV600S slider behavior in 1.23.4-nima.7

A positive Mist write selects Manual, including when the current automatic output already matches the requested level. A positive humidity target selects Humidity. Warm Mist changes only heat. Mist at zero turns off the unit directly.

The device confirms each transition before the plugin sends the level or target. If the first read lags, the plugin retries the read once. A failed confirmation leaves the dependent setting untouched and returns a HomeKit error. After power-on the plugin rechecks the mode because the off-state reading can describe the previous session.

The package build starts from an empty output directory. The npm ignore rules also exclude numbered copies left by file synchronization.

## LV600S target humidity in 1.23.4-nima.6

Moving the humidity slider to a positive value selects humidity control. Both LV600S generations use the value `humidity`. A602S sends it in `mode` and A603S in `workMode`. Manual mist control and a humidity target are separate operating modes.

After changing mode, check the actual device status before sending a target. If the first response still shows the previous mode, wait 500 ms and check once more. If neither read confirms the transition, keep the previous target and report the failure to HomeKit. A fresh confirmed match skips the transition. Rejected commands log numeric cloud and device codes without response bodies.

## Behavior carried forward from 1.23.4-nima.5

- Both fan sliders retain their HomeKit identity and clear old level restrictions. Positive percentages map to at least level 1. HomeKit receives the rounded device percentage after the write completes.
- Mist 0 powers off the humidifier. Warm Mist 0 disables heat. Heat stays disabled when main power is off or cannot be verified. A stale power reading triggers a fresh check before enabling heat.
- Independent 300 ms timers group changes to the same slider. An explicit power-off overrides pending mist and humidity changes. Waiting requests share the outcome. Sequential actions run in order per device, and commands have priority over queued background polls.
- The overall write deadline is 7.5 seconds including queueing. An already transmitted command may still execute. Confirmed steps are published even when a later step fails. The default command timeout is 5.5 seconds, capped at 6 seconds. Background status requests use a 2.2 second timeout and a 2.5 second abort signal.
- Recent commands take precedence over conflicting readings for five seconds. Missing and invalid telemetry fields retain their previous values. Off and idle are separate states. After a temporary failure or 45 seconds without confirmation, a cached power value cannot suppress a new power command.
- After a control change, a follow-up poll runs after 5.5 seconds of inactivity. Otherwise the configured interval applies while running, with a minimum 60 seconds while off. Failures increase the interval up to five minutes, respecting longer user settings. Quota errors pause API calls for five minutes and double the cooldown on repeated failures up to an hour. Debug logs include queue time, request duration, reading age and failure counts.
- Invalid discovery responses retain the cache. Retry discovery after five minutes and retry individual device initialization after one minute, respecting quota delays. A complete successful inventory can remove absent devices.
- Session timestamps accept seconds or milliseconds and migrate older cache files without renewing the token. Session renewal retries token errors once and records the issuance time even for opaque tokens. Only the device name is kept in accessory context. Protect Homebridge configuration and backup files separately.

## Installation and rollback

Keep a protected backup of the plugin, its cache and the dependency manifest. Install the built tarball as a local file dependency in Homebridge storage and restart the Levoit child bridge. Verify discovery, existing accessory identity and both sliders after the next poll. A registry update replaces this fork. To return to upstream, reinstall homebridge-levoit-humidifiers@1.23.4, replace the local file dependency with the upstream version and restart the child bridge. Keep the current cache to avoid restoring old credentials.

## Diagnosing a shared Apple Home outage

Record when Home first shows Updating and which hub is active under Home
Settings → Home Hubs & Bridges. Compare an unrelated child bridge and check
the Homebridge UI locally. Cached readings can survive a cloud failure, so
also check for a successful VeSync refresh after any timeout.

Compare the timing of cloud errors with the full outage window. If several
bridges are unreachable in Home while local reads and their independent
data sources still work, check hub connectivity and try another preferred
hub. Verify recovery in Home before changing polling intervals or resetting
pairings. A quiet TCP connection alone cannot identify the active hub.
