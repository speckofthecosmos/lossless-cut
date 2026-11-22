// Finds a repeated loop in a clip, such as a looping clip saved from a social media app that plays the
// same few seconds two or three times. Works on tiny greyscale thumbnails of every frame.

export const loopThumbWidth = 16;
export const loopThumbHeight = 32;
const thumbPixels = loopThumbWidth * loopThumbHeight;

/** Longer clips are not searched (the cost grows with the length squared). */
export const maxLoopDetectDuration = 60;

const ratio = 0.35; // best offset score / median offset score below this = a loop
const identical = 1; // mean difference per pixel (of 255) below which two thumbnails are copies
const minLoopSeconds = 1; // shorter loops are not looked for
const minTailSeconds = 0.5; // nor loops that repeat for less than this at the end
const openingSeconds = 2; // copies that start within this many seconds replay the clip's opening
const black = 20; // mean luma under this = a black frame

export interface LoopInFrames {
  /** Length of the loop, in frames */
  periodFrames: number,
  /** The first frame of the copies */
  repeatStartsFrame: number,
  /** Frame ranges [start, end) to keep, in play order */
  ranges: [number, number][],
}

/**
@param frames `loopThumbWidth` x `loopThumbHeight` 8-bit greyscale thumbnails of every frame, back to back
@param fps the rate of `frames`
@returns the kept frame ranges, or undefined if the clip doesn't loop
*/
export function findLoop(frames: Uint8Array, fps: number): LoopInFrames | undefined {
  const frame = (i: number) => frames.subarray(i * thumbPixels, (i + 1) * thumbPixels);
  const diff = (i: number, j: number) => {
    const a = frame(i);
    const b = frame(j);
    let sum = 0;
    for (let p = 0; p < thumbPixels; p += 1) sum += Math.abs(a[p]! - b[p]!);
    return sum;
  };
  const isBlack = (i: number) => frame(i).reduce((sum, v) => sum + v, 0) < black * thumbPixels;

  let total = Math.floor(frames.length / thumbPixels);
  while (total > 0 && isBlack(total - 1)) total -= 1; // some exports end on a black frame

  const lo = Math.trunc(minLoopSeconds * fps);
  const tail = Math.trunc(minTailSeconds * fps);
  if (total - tail <= lo) return undefined;

  const score = (lag: number, step: number) => {
    let sum = 0;
    let count = 0;
    for (let i = lag; i < total; i += step) {
      sum += diff(i, i - lag);
      count += 1;
    }
    return sum / count;
  };

  // 1. Loop length: the offset whose frames best match the frames that far earlier.
  const scores: { s: number, lag: number }[] = [];
  for (let lag = lo; lag < total - tail; lag += 1) scores.push({ s: score(lag, 2), lag });
  const median = scores.map(({ s }) => s).toSorted((a, b) => a - b)[Math.floor(scores.length / 2)]!;
  if (median <= 0) return undefined; // a frozen picture matches everywhere
  const hits = scores.filter(({ s }) => s / median < ratio);
  if (hits.length === 0) return undefined;
  const first = hits[0]!.lag; // the loop, not a later multiple of it
  // the best score near the first hit (ties go to the shorter lag)...
  let rough = hits[0]!;
  for (const hit of hits) {
    if (hit.lag - first > fps * 0.5) break;
    if (hit.s < rough.s) rough = hit;
  }
  // ...then refined frame by frame
  let period = -1;
  let periodScore = Infinity;
  for (let lag = Math.max(lo, rough.lag - 2); lag < Math.min(total - tail, rough.lag + 3); lag += 1) {
    const s = score(lag, 1);
    if (s >= periodScore) continue;
    periodScore = s;
    period = lag;
  }
  if (period <= lo + 2) return undefined; // a slope into the search floor, not a dip

  // 2. Cut where the frames become copies: the earliest frame from which the rest of the clip matches
  // the frames one period earlier (+-1 frame, for 15->30 fps doubling).
  const aligned: number[] = [];
  for (let i = period; i < total; i += 1) {
    aligned.push(Math.min(...[-1, 0, 1].map((d) => diff(i, Math.max(0, i - period + d)))) / thumbPixels);
  }
  let repeat = period;
  for (let s = 0; s < aligned.length; s += 1) {
    if (aligned[s]! >= identical) continue;
    const rest = aligned.slice(s).toSorted((a, b) => a - b);
    if (rest[Math.floor(rest.length / 2)]! < identical) {
      repeat = period + s;
      break;
    }
  }

  let start = 0;
  while (start < repeat - 1 && isBlack(start)) start += 1;
  let end = repeat;
  while (end > start + 1 && isBlack(end - 1)) end -= 1;

  // 3. Saved mid-loop: when the copies repeat the clip's opening, the stretch from the last big picture
  // jump up to the copies is the loop's real beginning. Play it first.
  let ranges: [number, number][] = [[start, end]];
  const copiesFrom = repeat - period;
  if (repeat < total && copiesFrom <= fps * openingSeconds && end - copiesFrom > fps) {
    // The boundary itself (last kept frame -> first copy) is a candidate too: when it is the biggest
    // jump, the clip was saved at the loop's start and is already in order.
    const last = end < total ? end + 1 : end;
    let seam = copiesFrom + 1;
    for (let i = seam + 1; i < last; i += 1) {
      if (diff(i, i - 1) > diff(seam, seam - 1)) seam = i;
    }
    if (start < seam && seam < end) ranges = [[seam, end], [start, seam]];
  }

  return { periodFrames: period, repeatStartsFrame: repeat, ranges };
}
