/**
 * HomeKit exposes fan speed in percent. VeSync uses a model-specific number
 * of steps. Reads and event notifications must use the same rounding rule.
 */
export function toPercent(level: number, max: number): number {
  if (max <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((level / max) * 100)));
}

/** Reserve zero for a deliberate off request, even on a three-step slider. */
export function toLevel(percent: number, max: number): number {
  if (percent <= 0 || max <= 0) return 0;
  const nearest = Math.round((percent / 100) * max);
  return Math.max(1, Math.min(max, nearest));
}
