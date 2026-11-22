// eslint-disable-next-line import-js/no-extraneous-dependencies
import { describe, expect, test } from 'vitest';

import { orderSeries } from './seriesOrder.ts';
import { loopThumbHeight, loopThumbWidth } from './loopDetect.ts';

const pixels = loopThumbWidth * loopThumbHeight;

// Smooth, never-repeating footage: every pixel is a slow sine wave with its own frequency and phase
function footage(seed: number) {
  let state = seed;
  const random = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  const waves = Array.from({ length: pixels }, () => ({ frequency: 0.01 + random() * 0.04, phase: random() * 2 * Math.PI }));
  return (t: number) => waves.map(({ frequency, phase }) => Math.round(130 + 80 * Math.sin(frequency * t + phase)));
}

// a clip showing frames [from, to) of the footage
const piece = (source: (t: number) => number[], from: number, to: number) => Uint8Array.from(Array.from({ length: to - from }, (_, i) => source(from + i)).flat());

const a = footage(1);
const b = footage(2);

describe('orderSeries', () => {
  test('a continuous series, shuffled, comes out as one group in order', () => {
    const pieces = [[0, 45], [45, 100], [100, 140], [140, 200], [200, 260], [260, 300]].map(([from, to]) => piece(a, from!, to!));
    const shuffle = [3, 0, 5, 1, 4, 2];
    const { groups, joins } = orderSeries(shuffle.map((i) => pieces[i]!));
    expect(groups.map((group) => group.map((i) => shuffle[i]))).toStrictEqual([[0, 1, 2, 3, 4, 5]]);
    expect(joins.every((join) => join.confident && join.overlapFrames === 0)).toBe(true);
  });

  test('two unrelated series, interleaved, come out as two groups, each in order, with the guess between them marked', () => {
    const clips = [piece(a, 50, 100), piece(b, 0, 50), piece(a, 0, 50), piece(b, 100, 150), piece(a, 100, 150), piece(b, 50, 100)];
    const { groups, joins } = orderSeries(clips);
    expect(groups.toSorted((x, y) => x[0]! - y[0]!)).toStrictEqual([[1, 5, 3], [2, 0, 4]]);
    const split = joins.filter((join) => !join.confident);
    expect(split).toHaveLength(1);
    expect(split[0]!.cost).toBeGreaterThan(4);
    // the best guess continues from the end of the first group to the start of the second
    expect(split[0]!.from).toBe(groups[0]!.at(-1));
    expect(split[0]!.to).toBe(groups[1]![0]);
  });

  test('a series with a gap in the recording is split there, in the best-guess order', () => {
    const clips = [piece(a, 150, 200), piece(a, 0, 50), piece(a, 200, 250), piece(a, 50, 110)];
    const { groups, joins } = orderSeries(clips);
    expect(groups).toStrictEqual([[1, 3], [0, 2]]);
    expect(joins.map((join) => join.confident)).toStrictEqual([true, false, true]);
    expect(joins[1]).toMatchObject({ from: 3, to: 0 });
  });

  test('a clip that starts with the last frames of the one before it', () => {
    const { groups, joins } = orderSeries([piece(a, 45, 100), piece(a, 0, 50)]);
    expect(groups).toStrictEqual([[1, 0]]);
    expect(joins[0]).toMatchObject({ from: 1, to: 0, overlapFrames: 5, confident: true });
  });

  test('identical still clips: any order fits, so none of the joins is confident', () => {
    const still = piece(a, 0, 1);
    const clip = Uint8Array.from(Array.from({ length: 20 }, () => [...still]).flat());
    const { groups, joins } = orderSeries([clip, clip, clip]);
    expect(groups.flat().toSorted((x, y) => x - y)).toStrictEqual([0, 1, 2]);
    expect(groups).toHaveLength(3);
    expect(joins.map((join) => join.confident)).toStrictEqual([false, false]);
  });

  test('a single clip', () => {
    expect(orderSeries([piece(a, 0, 30)])).toStrictEqual({ groups: [[0]], joins: [] });
  });

  test('a clip without frames goes last', () => {
    const { groups } = orderSeries([new Uint8Array(0), piece(a, 30, 60), piece(a, 0, 30)]);
    expect(groups).toStrictEqual([[2, 1], [0]]);
  });

  test('no clips', () => {
    expect(orderSeries([])).toStrictEqual({ groups: [], joins: [] });
  });
});
