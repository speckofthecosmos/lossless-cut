// Puts clips that were recorded as one continuous series (e.g. a long recording saved as many short clips) back in order,
// by matching how each clip ends with how the others start. Works on the same tiny greyscale thumbnails as `findLoop`
// (with any repeated loop already removed). The same idea as frame-reordering tools (a distance matrix, then a path
// through it), but where a join is only a guess, a new group starts there, so a guess is never hidden.

import { loopThumbHeight, loopThumbWidth } from './loopDetect.ts';

const thumbPixels = loopThumbWidth * loopThumbHeight;

// coarse signature: the thumbnail averaged in blocks of this many pixels per side
const block = 4;
// how many frames at the end of a clip may also be at the start of the next one (overlapping recordings)
const maxOverlap = 15;
// a frame that differs from another by less than this many typical steps is a copy of it
const overlapSteps = 0.5;
// candidates per clip that are compared frame by frame after the coarse match
const shortlist = 8;
// a join costing at most this many typical frame-to-frame steps can be a confident match...
const confidentSteps = 4;
// ...if the next best successor (and predecessor) costs at least this many times more
const confidentMargin = 1.5;

export interface SeriesJoin {
  /** Index of the earlier clip */
  from: number,
  /** Index of the clip that follows it */
  to: number,
  /** How much the end of `from` differs from the start of `to`, in typical frame-to-frame steps (lower is better; about 1 for a continuous recording) */
  cost: number,
  /** Frames at the end of `from` that `to` starts with (they would be shown twice if both clips are played in full) */
  overlapFrames: number,
  /** Whether this is a confident match. If not, it is only the closest guess, and `to` starts a new group */
  confident: boolean,
}

export interface SeriesOrder {
  /** All clip indices in the best-guess order, split into groups where a join is only a guess. Playing the groups in this order is the overall best guess. */
  groups: number[][],
  /** The join between each pair of consecutive clips in the overall order (one fewer than the number of clips) */
  joins: SeriesJoin[],
}

const numFrames = (clip: Uint8Array) => Math.floor(clip.length / thumbPixels);
const frameAt = (clip: Uint8Array, i: number) => clip.subarray(i * thumbPixels, (i + 1) * thumbPixels);

function diff(a: Uint8Array, b: Uint8Array) {
  let sum = 0;
  for (let p = 0; p < a.length; p += 1) sum += Math.abs(a[p]! - b[p]!);
  return sum / a.length;
}

function coarse(frame: Uint8Array) {
  const w = loopThumbWidth / block;
  const h = loopThumbHeight / block;
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let sum = 0;
      for (let dy = 0; dy < block; dy += 1) {
        for (let dx = 0; dx < block; dx += 1) sum += frame[(y * block + dy) * loopThumbWidth + x * block + dx]!;
      }
      out[y * w + x] = Math.round(sum / (block * block));
    }
  }
  return out;
}

const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

function bestTwo(scored: { i: number, cost: number }[]) {
  const sorted = scored.toSorted((x, y) => x.cost - y.cost || x.i - y.i);
  return { best: sorted[0], second: sorted[1] };
}

const isClear = ({ best, second }: ReturnType<typeof bestTwo>) => (
  best != null && best.cost <= confidentSteps && (second == null || second.cost > best.cost * confidentMargin)
);

/** @param clips `loopThumbWidth` x `loopThumbHeight` 8-bit greyscale thumbnails of every frame of each clip, back to back. Clips without frames can't be matched and go last, each as its own group. */
export function orderSeries(clips: Uint8Array[]): SeriesOrder {
  const withFrames = clips.flatMap((clip, i) => (numFrames(clip) > 0 ? [i] : []));

  // a typical step between neighbouring frames, so that costs mean the same for footage with more or less motion
  const steps: number[] = [];
  withFrames.forEach((i) => {
    const clip = clips[i]!;
    for (let f = 1; f < numFrames(clip); f += 1) steps.push(diff(frameAt(clip, f - 1), frameAt(clip, f)));
  });
  // still pictures have no motion; don't let that make every tiny difference look huge
  const step = Math.max(median(steps), 0.5);

  const tails = (clip: Uint8Array) => {
    const count = numFrames(clip);
    return Array.from({ length: Math.min(maxOverlap + 1, count) }, (_, o) => frameAt(clip, count - 1 - o));
  };

  // 1. Coarse: compare a small signature of each clip's last frames with the first frame of every other clip, keep the best few
  const coarseTails = new Map(withFrames.map((i) => [i, tails(clips[i]!).map((frame) => coarse(frame))]));
  const coarseHeads = new Map(withFrames.map((i) => [i, coarse(frameAt(clips[i]!, 0))]));
  const candidates = new Map(withFrames.map((a) => {
    const scored = withFrames.filter((b) => b !== a).map((b) => ({ b, cost: Math.min(...coarseTails.get(a)!.map((tail) => diff(tail, coarseHeads.get(b)!))) }));
    return [a, new Set(scored.toSorted((x, y) => x.cost - y.cost || x.b - y.b).slice(0, shortlist).map(({ b }) => b))];
  }));

  // 2. Fine: frame by frame at full thumbnail size, also finding how many frames overlap
  const fineCache = new Map<string, { cost: number, overlapFrames: number }>();
  function join(a: number, b: number) {
    const key = `${a}-${b}`;
    let result = fineCache.get(key);
    if (result == null) {
      const head = frameAt(clips[b]!, 0);
      const costs = tails(clips[a]!).map((tail) => diff(tail, head) / step);
      // b starts with a copy of one of a's last frames (much closer than one step): the clips overlap from there
      const copyOf = costs.findIndex((cost) => cost < overlapSteps);
      result = copyOf !== -1 ? { cost: costs[copyOf]!, overlapFrames: copyOf + 1 } : { cost: costs[0]!, overlapFrames: 0 };
      fineCache.set(key, result);
    }
    return result;
  }

  const successors = new Map(withFrames.map((a) => [a, bestTwo([...candidates.get(a)!].map((b) => ({ i: b, cost: join(a, b).cost })))]));
  const predecessors = new Map(withFrames.map((b) => [b, bestTwo(withFrames.filter((a) => a !== b && candidates.get(a)!.has(b)).map((a) => ({ i: a, cost: join(a, b).cost })))]));

  // 3. Chain the confident joins: a's clear best successor is b, and b's clear best predecessor is a
  const next = new Map<number, number>();
  const prev = new Map<number, number>();
  withFrames.forEach((a) => {
    const successor = successors.get(a)!;
    const b = successor.best?.i;
    if (b == null || !isClear(successor)) return;
    const predecessor = predecessors.get(b)!;
    if (predecessor.best?.i !== a || !isClear(predecessor)) return;
    next.set(a, b);
    prev.set(b, a);
  });
  // break any cycle (e.g. clips that all show the same thing) at its weakest join
  const seen = new Set<number>();
  withFrames.forEach((start) => {
    const path: number[] = [];
    let i: number | undefined = start;
    while (i != null && !seen.has(i)) {
      seen.add(i);
      path.push(i);
      i = next.get(i);
    }
    if (i == null || !path.includes(i)) return;
    const cycle = path.slice(path.indexOf(i));
    const weakest = cycle.reduce((worst, a) => (join(a, next.get(a)!).cost > join(worst, next.get(worst)!).cost ? a : worst));
    prev.delete(next.get(weakest)!);
    next.delete(weakest);
  });

  const chains = withFrames.filter((i) => !prev.has(i)).map((head) => {
    const group = [head];
    for (let i = next.get(head); i != null; i = next.get(i)) group.push(i);
    return group;
  });

  // 4. Order the groups: start with the one that least looks like it follows anything,
  // then always take the group whose first clip is the closest guess after the last clip so far
  const bestIncoming = (group: number[]) => Math.min(...chains.filter((other) => other !== group).map((other) => join(other.at(-1)!, group[0]!).cost));
  const groups: number[][] = [];
  const remaining = new Set(chains);
  if (chains.length > 0) {
    const first = chains.reduce((best, group) => (bestIncoming(group) > bestIncoming(best) ? group : best));
    groups.push(first);
    remaining.delete(first);
  }
  while (remaining.size > 0) {
    const last = groups.at(-1)!.at(-1)!;
    const closest = [...remaining].reduce((best, group) => (join(last, group[0]!).cost < join(last, best[0]!).cost ? group : best));
    groups.push(closest);
    remaining.delete(closest);
  }
  clips.forEach((clip, i) => {
    if (numFrames(clip) === 0) groups.push([i]);
  });

  const order = groups.flat();
  const joins = order.slice(1).map((to, k) => {
    const from = order[k]!;
    const { cost, overlapFrames } = numFrames(clips[from]!) > 0 && numFrames(clips[to]!) > 0 ? join(from, to) : { cost: Infinity, overlapFrames: 0 };
    return { from, to, cost, overlapFrames, confident: next.get(from) === to };
  });

  return { groups, joins };
}
