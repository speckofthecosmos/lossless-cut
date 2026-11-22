import { describe, expect, test } from 'vitest';

import { getPartIndexAt, getSequenceTiming, planBuffer } from './sequencePlan';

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
