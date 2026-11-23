// A group of clips (e.g. opened as a series) is a list of whole, mutually compatible files ("parts", see util/ffconcat.ts)
// played back to back. These helpers map between that list, the segments shown on the timeline (one per original clip)
// and the pieces of the parts that an export of those segments needs.

import type { FfconcatPart } from './ffconcat';
import type { ConcatProblem } from './concat';

/** Length of a part in the group (seconds) */
export const getPartLength = (part: FfconcatPart) => Math.min(part.duration ?? Infinity, part.outpoint ?? Infinity);

/** Where each part starts in the group (seconds) */
export function getPartStarts(parts: FfconcatPart[]) {
  const starts: number[] = [];
  let t = 0;
  parts.forEach((part) => {
    starts.push(t);
    t += getPartLength(part);
  });
  return starts;
}

const getSourcePath = (part: FfconcatPart) => part.source?.path ?? part.path;

/** One segment per original clip, in play order (neighbouring parts from the same clip, e.g. a loop saved mid-way, are one segment) */
export function getGroupSegments(parts: FfconcatPart[]) {
  const starts = getPartStarts(parts);
  const segments: { start: number, end: number, sourcePath: string }[] = [];
  parts.forEach((part, i) => {
    const start = starts[i]!;
    const end = start + getPartLength(part);
    const last = segments.at(-1);
    if (last != null && last.sourcePath === getSourcePath(part)) last.end = end;
    else segments.push({ start, end, sourcePath: getSourcePath(part) });
  });
  return segments;
}

export interface SegmentPiece {
  /** Index in `parts` */
  partIndex: number,
  /** The part of the part's file to play (seconds from its start) */
  start: number,
  end: number,
  /** Whether that is the whole part, so it can be used as it is */
  whole: boolean,
}

/**
The pieces of parts that make up a segment of the group, in order. A segment can span several parts and start or end inside one.
`tolerance`: boundaries this close to a part's start or end are taken to be on it (e.g. half a frame).
*/
export function getSegmentPieces(parts: FfconcatPart[], { start, end }: { start: number, end: number }, tolerance: number) {
  const starts = getPartStarts(parts);
  const pieces: SegmentPiece[] = [];
  parts.forEach((part, partIndex) => {
    const partStart = starts[partIndex]!;
    const length = getPartLength(part);
    const from = Math.max(0, start - partStart);
    const to = Math.min(length, end - partStart);
    if (to - from <= tolerance) return;
    const snappedFrom = from <= tolerance ? 0 : from;
    const snappedTo = length - to <= tolerance ? length : to;
    pieces.push({ partIndex, start: snappedFrom, end: snappedTo, whole: snappedFrom === 0 && snappedTo === length });
  });
  return pieces;
}

/** What a group consists of, for telling the user */
export function summarizeGroup(parts: FfconcatPart[]) {
  const sources = new Map<string, { loopRemoved: boolean, reencoded: Set<string> }>();
  parts.forEach((part) => {
    const path = getSourcePath(part);
    const source = sources.get(path) ?? { loopRemoved: false, reencoded: new Set<string>() };
    if (part.source?.loopRemoved) source.loopRemoved = true;
    if (part.source != null && part.source.how !== 'copy') source.reencoded.add(part.source.how);
    sources.set(path, source);
  });
  const all = sources.values().toArray();
  return {
    clips: sources.size,
    duration: parts.reduce((sum, part) => sum + getPartLength(part), 0),
    loopsRemoved: all.filter((s) => s.loopRemoved).length,
    reencodedMismatch: all.filter((s) => s.reencoded.has('reencode-mismatch')).length,
    reencodedCut: all.filter((s) => !s.reencoded.has('reencode-mismatch') && s.reencoded.has('reencode-cut')).length,
    reencodedAll: all.filter((s) => s.reencoded.has('reencode-all')).length,
    stills: all.filter((s) => s.reencoded.has('reencode-still')).length,
    copied: all.filter((s) => s.reencoded.size === 0).length,
  };
}

/**
When the list (all items played back to back) changes, moves segments on it (seconds) with the item each one starts in, from where the
items started `before` to where they start `after` (by item); a segment of an item that is no longer there is left out.
*/
export function moveSegmentsWithItems<T extends { start: number, end?: number | undefined }>(segments: T[], before: Map<string, number>, after: Map<string, number>) {
  const itemsBefore = [...before].toSorted((a, b) => a[1] - b[1]);
  return segments.flatMap((segment) => {
    const [item, start] = itemsBefore.findLast(([, itemStart]) => itemStart <= segment.start) ?? [];
    const newStart = item != null ? after.get(item) : undefined;
    if (start == null || newStart == null) return [];
    const shift = newStart - start;
    return [{ ...segment, start: segment.start + shift, ...(segment.end != null && { end: segment.end + shift }) }];
  });
}

/** A short description of why a file doesn't match the others, e.g. "width 1280 instead of 320, a track is missing" */
export function describeConcatProblems(problems: ConcatProblem[]) {
  const words = problems.map((problem) => {
    if (problem.type === 'parameter_mismatch') return `${problem.key.replaceAll('_', ' ')} ${problem.values[1] ?? '?'} instead of ${problem.values[0] ?? '?'}`;
    if (problem.type === 'missing') return 'a track is missing';
    if (problem.type === 'extraneous') return 'an extra track';
    return 'frames hidden by an edit list';
  });
  return [...new Set(words)].join(', ');
}
