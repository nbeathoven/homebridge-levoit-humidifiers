import { timing } from './timing';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { CharacteristicSetHandler } from 'homebridge';

// Carry the caller's cancellation signal across async boundaries without
// sharing one controller across unrelated HomeKit requests.
const writes = new AsyncLocalStorage<AbortSignal>();

/** A queued action may outlive its HomeKit caller. Check again at dispatch. */
export function writeSignal() {
  const signal = writes.getStore();
  if (signal?.aborted) throw new Error('VeSync write deadline exceeded');
  return signal;
}

/**
 * One deadline covers slider settling, queueing, login and every step of a
 * command. An abort stops further work but cannot undo a transmitted request.
 */
export function boundedWrite(
  handler: CharacteristicSetHandler,
  limit: number = timing.writeDeadline,
) {
  return async (...args: Parameters<CharacteristicSetHandler>) => {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error('VeSync write deadline exceeded'));
          }, limit);
        }),
        writes.run(controller.signal, () => handler(...args)),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
}

/** VeSync can reject a command in an otherwise successful HTTP response. */
export async function checked(command: Promise<boolean>) {
  if (!(await command)) throw new Error('VeSync rejected the requested change');
}

// Keep power, mode and level changes together. A later action for the same
// device waits for all three steps, while other devices may proceed.
const deviceQueues = new Map<string, Promise<void>>();
export function ordered(
  uuid: string,
  action: () => Promise<void>,
): Promise<void> {
  const previous = deviceQueues.get(uuid) ?? Promise.resolve();
  // A rejection belongs to the previous caller. Let the next action run.
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      writeSignal();
      await action();
    });
  deviceQueues.set(uuid, next);
  // Only the last queued action owns cleanup for this device.
  const clear = () => {
    if (deviceQueues.get(uuid) === next) deviceQueues.delete(uuid);
  };
  next.then(clear, clear);
  return next;
}
