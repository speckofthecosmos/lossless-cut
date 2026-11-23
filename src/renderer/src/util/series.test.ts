import { describe, expect, test } from 'vitest';

import { describeConcatProblems, getGroupSegments, getPartStarts, getSegmentPieces, moveSegmentsWithItems, summarizeGroup } from './series';
import type { FfconcatPart } from './ffconcat';

const parts: FfconcatPart[] = [
  // a clip saved mid-loop: two re-encoded parts
  { path: '/cache/0.mp4', duration: 1, source: { path: '/a.mp4', start: 1, end: 2, loopRemoved: true, how: 'reencode-cut' } },
  { path: '/cache/1.mp4', duration: 1, source: { path: '/a.mp4', start: 0, end: 1, loopRemoved: true, how: 'reencode-cut' } },
  // copied, loop cut off its end
  { path: '/b.mp4', duration: 4, outpoint: 2, source: { path: '/b.mp4', start: 0, end: 2, loopRemoved: true, how: 'copy' } },
  // re-encoded to match
  { path: '/cache/3.mp4', duration: 3, source: { path: '/c.mov', start: 0, end: 3, loopRemoved: false, how: 'reencode-mismatch' } },
  // copied as it is
  { path: '/d.mp4', duration: 2 },
];

describe('group parts', () => {
  test('starts and one segment per clip', () => {
    expect(getPartStarts(parts)).toStrictEqual([0, 1, 2, 4, 7]);
    expect(getGroupSegments(parts)).toStrictEqual([
      { start: 0, end: 2, sourcePath: '/a.mp4' },
      { start: 2, end: 4, sourcePath: '/b.mp4' },
      { start: 4, end: 7, sourcePath: '/c.mov' },
      { start: 7, end: 9, sourcePath: '/d.mp4' },
    ]);
  });

  test('a segment on part boundaries is whole parts', () => {
    expect(getSegmentPieces(parts, { start: 0, end: 2.01 }, 0.02)).toStrictEqual([
      { partIndex: 0, start: 0, end: 1, whole: true },
      { partIndex: 1, start: 0, end: 1, whole: true },
    ]);
  });

  test('a segment inside parts gives trimmed pieces', () => {
    expect(getSegmentPieces(parts, { start: 3, end: 5.5 }, 0.02)).toStrictEqual([
      { partIndex: 2, start: 1, end: 2, whole: false },
      { partIndex: 3, start: 0, end: 1.5, whole: false },
    ]);
  });

  test('summary counts clips, not parts', () => {
    expect(summarizeGroup(parts)).toStrictEqual({ clips: 4, duration: 9, loopsRemoved: 2, reencodedMismatch: 1, reencodedCut: 1, reencodedAll: 0, stills: 0, copied: 2 });
  });

  test('describes problems', () => {
    expect(describeConcatProblems([
      { type: 'parameter_mismatch', index: 0, key: 'width', values: [320, 1280] },
      { type: 'missing', index: 1 },
      { type: 'missing', index: 2 },
    ])).toBe('width 1280 instead of 320, a track is missing');
  });
});

test('moveSegmentsWithItems: cuts on the list stay with their items when the list changes', () => {
  // items a (0-3 s), b (3-6 s)
  const before = new Map([['a', 0], ['b', 3]]);
  const segments = [{ start: 1, end: 2, name: 'in a' }, { start: 3.5, end: 4, name: 'in b' }, { start: 5 }];
  // c added at the end: nothing moves
  expect(moveSegmentsWithItems(segments, before, new Map([['a', 0], ['b', 3], ['c', 6]]))).toStrictEqual(segments);
  // c (2 s) added first: everything 2 s later
  expect(moveSegmentsWithItems(segments, before, new Map([['c', 0], ['a', 2], ['b', 5]]))).toStrictEqual([{ start: 3, end: 4, name: 'in a' }, { start: 5.5, end: 6, name: 'in b' }, { start: 7 }]);
  // swapped
  expect(moveSegmentsWithItems(segments, before, new Map([['b', 0], ['a', 3]]))).toStrictEqual([{ start: 4, end: 5, name: 'in a' }, { start: 0.5, end: 1, name: 'in b' }, { start: 2 }]);
  // a removed: its cut goes with it
  expect(moveSegmentsWithItems(segments, before, new Map([['b', 0]]))).toStrictEqual([{ start: 0.5, end: 1, name: 'in b' }, { start: 2 }]);
});
