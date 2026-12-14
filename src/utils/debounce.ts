import { ordered } from './write';
import type { CharacteristicValue } from 'homebridge';

// Only coalesce writes to the same control. All callers observe the final
// command's result, including failures, before acknowledging HomeKit.
interface Batch {
  timer: NodeJS.Timeout;
  result: Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
}
const batches = new Map<string, Batch>();

export function debounceSet(
  uuid: string,
  control: string,
  value: CharacteristicValue,
  callback: (value: number) => Promise<void>,
): Promise<void> {
  const key = uuid + ':' + control;
  const previous = batches.get(key);
  if (previous) clearTimeout(previous.timer);
  const timer = setTimeout(async () => {
    batches.delete(key);
    try {
      await ordered(uuid, () => callback(Number(value)));
      batch.resolve();
    } catch (error) {
      batch.reject(error);
    }
  }, 300);
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const batch = previous ?? {
    timer,
    result: new Promise<void>((ok, fail) => {
      resolve = ok;
      reject = fail;
    }),
    resolve,
    reject,
  };
  batch.timer = timer;
  batches.set(key, batch);
  return batch.result;
}

// A later explicit power-off supersedes any slider waiting to turn it back on.
export function settlePending(
  uuid: string,
  controls: string[],
  outcome: Promise<void>,
) {
  for (const control of controls) {
    const key = uuid + ':' + control;
    const batch = batches.get(key);
    if (batch) {
      batches.delete(key);
      clearTimeout(batch.timer);
      outcome.then(batch.resolve, batch.reject);
    }
  }
}
