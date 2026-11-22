// Runs async tasks with a limited concurrency, in the order they were added.
// A task whose signal is aborted before it starts is never run, and its promise rejects with an AbortError.
export function createTaskQueue(concurrency: number) {
  let running = 0;
  const pending: (() => void)[] = [];

  const next = () => {
    if (running >= concurrency) return;
    const start = pending.shift();
    if (start) {
      start();
      next();
    }
  };

  return function run<T>(task: () => Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        if (signal.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        running += 1;
        task().then(resolve).catch(reject).finally(() => {
          running -= 1;
          next();
        });
      };

      pending.push(start);
      next();
    });
  };
}
