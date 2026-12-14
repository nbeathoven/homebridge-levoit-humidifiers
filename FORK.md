# LV600S Homebridge build

Based on upstream v1.23.4. Use Node 22 or 24. Install dependencies with `npm install --ignore-scripts --no-package-lock`, then run `npm run lint && npm run build && npm test && npm pack`. The tests use mock devices. No VeSync credentials are required.

## Behavior

- Clear legacy allowed-value lists when restoring fan speed controls. Positive percentages map to at least level 1. Mist 0 switches off the humidifier. Warm Mist 0 disables only heat. Enabling heat starts at the previous level or level 1.
- Group rapid writes by device and characteristic. Execute changes in order per device after the 300 ms slider delay. An explicit power-off cancels pending mist and humidity writes. Propagate command failures. The 7.5 second write deadline includes queueing and retries. An already transmitted command may still execute at the device.
- Keep readings on temporary API errors. Only an explicit offline response triggers the optional offline display. Refresh expired sessions once per request with updated headers and body. Default API timeout is 5.5 seconds, capped at 6 seconds.
- Keep accessories on failed or incomplete discovery and retry after five minutes. A successful complete inventory can still remove absent devices.
- Store only the accessory name in Homebridge context. Keep the session file owner-only. Protect existing Homebridge configuration and backups separately.

## Installation and rollback

Keep a protected backup of the plugin, its cache and the dependency manifest. Install the built tarball as a local file dependency in Homebridge storage and restart the Levoit child bridge. Verify discovery, existing accessory identity and both sliders after the next poll. A registry update replaces this fork. To return to upstream, reinstall homebridge-levoit-humidifiers@1.23.4, replace the local file dependency with the upstream version and restart the child bridge. Keep the current cache to avoid restoring old credentials.
