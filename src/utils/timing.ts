/**
 * Coordination between HomeKit, the local cache and VeSync. All values are
 * milliseconds. Keep the verification poll outside the cloud settling window.
 */
const cloudGrace = 5_000;
export const timing = {
  sliderQuietPeriod: 300,
  modeRetry: 500,
  // HAP times out at nine seconds. Reserve time to report a failed write.
  writeDeadline: 7_500,
  defaultRequestTimeout: 5_500,
  maxRequestTimeout: 6_000,
  // A status read already in flight must leave time for a queued command.
  statusTimeout: 2_200,
  statusDeadline: 2_500,
  cloudGrace,
  verifyAfterWrite: cloudGrace + 500,
  // A read may be served from cache longer than we trust it to skip a write.
  freshForWrite: 45_000,
  minimumRefreshGap: 15_000,
  offPollFloor: 60_000,
  maxPollBackoff: 300_000,
  deviceRetry: 60_000,
  discoveryRetry: 300_000,
  initialQuotaCooldown: 300_000,
  maxQuotaCooldown: 3_600_000,
} as const;
