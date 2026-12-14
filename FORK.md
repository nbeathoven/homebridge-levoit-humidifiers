# LV600S Homebridge build

Based on upstream v1.23.4. Use Node 22 or 24. Install dependencies with `npm install --ignore-scripts --no-package-lock`, then run `npm run lint && npm run build && npm test && npm pack`. The tests use mock devices. No VeSync credentials are required.

## Behavior in 1.23.4-nima.3

- Both fan sliders retain their HomeKit identity and clear old level restrictions. Positive percentages map to at least level 1. HomeKit receives the rounded device percentage after the write completes.
- Mist 0 powers off the humidifier. Warm Mist 0 disables heat. Heat stays disabled when main power is off or cannot be verified. A stale power reading triggers a fresh check before enabling heat.
- Independent 300 ms timers group changes to the same slider. An explicit power-off overrides pending mist and humidity changes. Waiting requests share the outcome. Sequential actions run in order per device, and commands have priority over queued background polls.
- The overall write deadline is 7.5 seconds including queueing. An already transmitted command may still execute. Confirmed steps are published even when a later step fails. The default command timeout is 5.5 seconds, capped at 6 seconds. Background status requests use a 2.2 second timeout and a 2.5 second abort signal.
- Recent commands take precedence over conflicting readings for five seconds. Missing and invalid telemetry fields retain their previous values. Off and idle are separate states. After a temporary failure or 45 seconds without confirmation, a cached power value cannot suppress a new power command.
- After a control change, a follow-up poll runs after 5.5 seconds of inactivity. Otherwise the configured interval applies while running, with a minimum 60 seconds while off. Failures increase the interval up to five minutes, respecting longer user settings. Quota errors pause API calls for five minutes and double the cooldown on repeated failures up to an hour. Debug logs include queue time, request duration, reading age and failure counts.
- Invalid discovery responses retain the cache. Retry discovery after five minutes and retry individual device initialization after one minute, respecting quota delays. A complete successful inventory can remove absent devices.
- Session renewal retries token errors once and records the issuance time even for opaque tokens. Only the device name is kept in accessory context. Protect Homebridge configuration and backup files separately.

## Installation and rollback

Keep a protected backup of the plugin, its cache and the dependency manifest. Install the built tarball as a local file dependency in Homebridge storage and restart the Levoit child bridge. Verify discovery, existing accessory identity and both sliders after the next poll. A registry update replaces this fork. To return to upstream, reinstall homebridge-levoit-humidifiers@1.23.4, replace the local file dependency with the upstream version and restart the child bridge. Keep the current cache to avoid restoring old credentials.
