// eslint-disable-next-line import-js/no-extraneous-dependencies
import { describe, expect, test } from 'vitest';

import { findLoop, loopThumbHeight, loopThumbWidth } from './loopDetect.ts';

const fps = 30;
const loop = 90; // 3 s
const pixels = loopThumbWidth * loopThumbHeight;

// Smooth, never-repeating footage: every pixel is a slow sine wave with its own frequency and phase.
// Neighbouring frames differ a little; frames far apart differ a lot.
function footage(seed: number) {
  let state = seed;
  const random = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  const waves = Array.from({ length: pixels }, () => ({ frequency: 0.05 + random() * 0.25, phase: random() * 2 * Math.PI }));
  return (t: number) => waves.map(({ frequency, phase }) => Math.round(130 + 80 * Math.sin(frequency * t + phase)));
}

const clip = (frames: number[][]) => Uint8Array.from(frames.flat());
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

const source = footage(1);
const other = footage(2);
const blackFrame = Array.from({ length: pixels }, () => 0);

describe('findLoop', () => {
  test('loop played twice', () => {
    const result = findLoop(clip([...range(0, loop), ...range(0, loop)].map((t) => source(t))), fps);
    expect(result).toStrictEqual({ periodFrames: loop, repeatStartsFrame: loop, ranges: [[0, loop]] });
  });

  test('loop played three times', () => {
    const result = findLoop(clip([...range(0, loop), ...range(0, loop), ...range(0, loop)].map((t) => source(t))), fps);
    expect(result).toStrictEqual({ periodFrames: loop, repeatStartsFrame: loop, ranges: [[0, loop]] });
  });

  test('loop played one and a half times', () => {
    expect(findLoop(clip([...range(0, loop), ...range(0, 45)].map((t) => source(t))), fps)?.ranges).toStrictEqual([[0, loop]]);
  });

  test('no loop', () => {
    expect(findLoop(clip(range(0, 2 * loop).map((t) => source(t))), fps)).toBeUndefined();
  });

  test('footage different from the first pass is not a loop', () => {
    expect(findLoop(clip([...range(0, loop).map((t) => source(t)), ...range(0, loop).map((t) => other(t))]), fps)).toBeUndefined();
  });

  test('still picture', () => {
    expect(findLoop(clip(range(0, 2 * loop).map(() => source(0))), fps)).toBeUndefined();
  });

  test('too short to search', () => {
    expect(findLoop(clip([...range(0, 20), ...range(0, 20)].map((t) => source(t))), fps)).toBeUndefined();
  });

  test('saved mid-loop: the loop\'s beginning is moved to the front', () => {
    // starts 1 s into the loop, plays to its end, then repeats from the start
    const result = findLoop(clip([...range(30, loop), ...range(0, loop), ...range(0, 45)].map((t) => source(t))), fps);
    expect(result).toStrictEqual({ periodFrames: loop, repeatStartsFrame: loop, ranges: [[60, loop], [0, 60]] });
  });

  test('second pass opens with new footage: it is kept, and only the exact copies are dropped', () => {
    // the first second of the second pass is new footage (the source carries on past the loop), then the loop's remainder repeats
    const result = findLoop(clip([...range(0, loop), ...range(loop, loop + 30), ...range(30, loop)].map((t) => source(t))), fps);
    expect(result).toStrictEqual({ periodFrames: loop, repeatStartsFrame: loop + 30, ranges: [[0, loop + 30]] });
  });

  test('trailing black frames are ignored', () => {
    const result = findLoop(clip([...[...range(0, loop), ...range(0, 45)].map((t) => source(t)), blackFrame, blackFrame, blackFrame]), fps);
    expect(result).toStrictEqual({ periodFrames: loop, repeatStartsFrame: loop, ranges: [[0, loop]] });
  });

  test('a partial frame at the end is ignored', () => {
    const frames = clip([...range(0, loop), ...range(0, loop)].map((t) => source(t)));
    const withPartial = new Uint8Array(frames.length + 100);
    withPartial.set(frames);
    withPartial.fill(255, frames.length);
    expect(findLoop(withPartial, fps)?.ranges).toStrictEqual([[0, loop]]);
  });
});
