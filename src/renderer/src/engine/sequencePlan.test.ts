import { describe, expect, test } from 'vitest';

import { createStreamCache, getPartIndexAt, getSequenceTiming, planBuffer } from './sequencePlan';

const timing = getSequenceTiming([10, 10, 10, 10, 10, 10, 10, 10, 10, 10]);

describe('sequence timing', () => {
  test('starts and part at a time', () => {
    expect(timing.starts.slice(0, 3)).toStrictEqual([0, 10, 20]);
    expect(getPartIndexAt(timing, 0)).toBe(0);
    expect(getPartIndexAt(timing, 9.999)).toBe(0);
    expect(getPartIndexAt(timing, 10)).toBe(1);
    expect(getPartIndexAt(timing, 1000)).toBe(9);
  });
});

describe('planBuffer', () => {
  test('the part at the playhead first, then the nearest ones', () => {
    expect(planBuffer(timing, { t: 35, buffered: new Set(), ahead: 20, behind: 5 }).toAdd).toStrictEqual([3, 4, 5]);
  });

  test('keeps what is near, removes what is far, never the current part', () => {
    const { toAdd, toRemove } = planBuffer(timing, { t: 55, buffered: new Set([0, 1, 4, 5, 9]), ahead: 10, behind: 0, keepAhead: 20, keepBehind: 10 });
    expect(toAdd).toStrictEqual([6]);
    expect(toRemove).toStrictEqual([0, 1, 9]);
  });

  test('a short part list is buffered entirely', () => {
    const short = getSequenceTiming([2, 2.5, 3]);
    expect(planBuffer(short, { t: 0, buffered: new Set() }).toAdd).toStrictEqual([0, 1, 2]);
  });
});

test('createStreamCache keeps the newest loaded streams, at most so many bytes', async () => {
  const get = createStreamCache<{ data: Uint8Array }>({ maxEntries: 10, maxBytes: 100 });
  const loads: string[] = [];
  const load = (key: string, bytes: number) => get(key, async () => {
    loads.push(key);
    return { data: new Uint8Array(bytes) };
  });
  await load('a', 60);
  await load('b', 30);
  await load('a', 60);
  expect(loads).toStrictEqual(['a', 'b']);
  // 120 bytes: the oldest goes
  await load('c', 30);
  await load('b', 30);
  await load('c', 30);
  await load('a', 60);
  expect(loads).toStrictEqual(['a', 'b', 'c', 'a']);
  // the newest is kept even when it alone is more than the limit
  const big = await load('d', 500);
  expect(big.data.byteLength).toBe(500);
  await load('d', 500);
  expect(loads).toStrictEqual(['a', 'b', 'c', 'a', 'd']);
});

test('createStreamCache: at most so many streams', async () => {
  const get = createStreamCache<undefined>({ maxEntries: 2, maxBytes: 100 });
  let n = 0;
  const load = async (key: string) => get(key, async () => { n += 1; });
  await load('a');
  await load('b');
  await load('c');
  await load('a');
  expect(n).toBe(4);
});
