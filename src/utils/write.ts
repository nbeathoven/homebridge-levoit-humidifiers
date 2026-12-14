import { AsyncLocalStorage } from 'node:async_hooks';
import type { CharacteristicSetHandler } from 'homebridge';

// Homebridge times writes out after 9s. Include queueing, login, retry and
// multi-step actions in one budget. Cancel queued requests before dispatch.
const writes = new AsyncLocalStorage<AbortSignal>();
export function writeSignal() {
  const signal = writes.getStore();
  if (signal?.aborted) throw new Error('VeSync write deadline exceeded');
  return signal;
}

export function boundedWrite(handler: CharacteristicSetHandler, limit = 7500) {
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

export async function checked(command: Promise<boolean>) {
  if (!(await command)) throw new Error('VeSync rejected the requested change');
}

// Serialize whole actions (for example, power then mode then level), not
// just individual HTTP calls. Never replay an expired queued action.
const tails = new Map<string, Promise<void>>();
export function ordered(
  uuid: string,
  action: () => Promise<void>,
): Promise<void> {
  const previous = tails.get(uuid) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      writeSignal();
      await action();
    });
  tails.set(uuid, next);
  const clear = () => {
    if (tails.get(uuid) === next) tails.delete(uuid);
  };
  next.then(clear, clear);
  return next;
}
