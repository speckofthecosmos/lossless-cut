import { describe, expect, test } from 'vitest';

import { describeConcatProblems, getGroupSegments, getPartStarts, getSegmentPieces, summarizeGroup } from './series';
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
