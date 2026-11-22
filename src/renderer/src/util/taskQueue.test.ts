import { describe, it, expect, vi } from 'vitest';

import { createTaskQueue } from './taskQueue';

const defer = () => {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  return { promise, resolve: () => resolve(true) };
};

describe('createTaskQueue', () => {
  it('limits concurrency and keeps order', async () => {
    const run = createTaskQueue(2);
    const started: number[] = [];
    const gates = [defer(), defer(), defer()];
    const { signal } = new AbortController();
    const results = gates.map((gate, i) => run(async () => {
      started.push(i);
      await gate.promise;
      return i;
    }, signal));

    expect(started).toStrictEqual([0, 1]);
    gates[0]!.resolve();
    await vi.waitFor(() => expect(started).toStrictEqual([0, 1, 2]));
    gates[1]!.resolve();
    gates[2]!.resolve();
    await expect(Promise.all(results)).resolves.toStrictEqual([0, 1, 2]);
  });

  it('does not run a task aborted while queued', async () => {
    const run = createTaskQueue(1);
    const gate = defer();
    const first = run(() => gate.promise, new AbortController().signal);
    const abortController = new AbortController();
    let ran = false;
    const second = run(async () => { ran = true; return true; }, abortController.signal);
    abortController.abort();
    gate.resolve();
    await first;
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    expect(ran).toBe(false);
  });

  it('keeps going after a task fails', async () => {
    const run = createTaskQueue(1);
    const { signal } = new AbortController();
    const failing = run(async () => { throw new Error('nope'); }, signal);
    const ok = run(async () => 'ok', signal);
    await expect(failing).rejects.toThrow('nope');
    await expect(ok).resolves.toBe('ok');
  });
});
