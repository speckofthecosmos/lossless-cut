import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useThrottledCallback } from 'use-debounce';

import type { FileFfprobeMeta } from '../ffmpeg';
import { readFileFfprobeMeta, getStreamFps } from '../ffmpeg';
import { createTaskQueue } from '../util/taskQueue';
import { getRealVideoStreams } from '../util/streams';
import { getConcatProblems, getListReferenceIndex } from '../util/concat';
import type { ConcatProblem } from '../util/concat';
import { isFfconcatPath, parseFfprobeDuration } from '../../../common/util';
import type { FfmpegHwAccel } from '../../../common/types';

const remote = window.require('@electron/remote');
const { ffmpeg: { analyzeClip } } = remote.require('./index.js');

export interface ClipAnalysis {
  ffprobeMeta: FileFfprobeMeta,
  duration: number,
  /** Frame rate of `thumbs` */
  fps: number,
  /** False if the clip is too long to be searched for a loop */
  loopChecked: boolean,
  /** Length of the repeated loop (seconds), if there is one */
  loopLength: number | undefined,
  /** The parts to keep (without the repeated loop), in play order, if there is a loop */
  keepRanges: { start: number, end: number }[] | undefined,
  /** Thumbnails of the kept frames (see analyzeClip), for putting the clips in order. Empty without video */
  thumbs: Uint8Array,
  /** Thumbnails of all frames (for a clip longer than the loop search limit: only its first and last second) */
  frames: Uint8Array,
  framesAreEnds: boolean,
  /** Where the copies of a repeated loop start (seconds) */
  repeatStart: number | undefined,
}

// Checking a clip decodes all of it (tiny), so don't hog the CPU, and leave room for the thumbnails
const runQueued = createTaskQueue(2);

async function analyze(path: string, ffmpegHwaccel: FfmpegHwAccel): Promise<ClipAnalysis> {
  const ffprobeMeta = await readFileFfprobeMeta(path);
  const duration = parseFfprobeDuration(ffprobeMeta.format.duration) ?? 0;
  const [videoStream] = getRealVideoStreams(ffprobeMeta.streams);
  if (videoStream == null || !(duration > 0)) return { ffprobeMeta, duration, fps: 30, loopChecked: false, loopLength: undefined, keepRanges: undefined, thumbs: new Uint8Array(), frames: new Uint8Array(), framesAreEnds: false, repeatStart: undefined };
  // (loop detection reads at most 60 frames per second)
  const fps = Math.min(getStreamFps(videoStream) ?? 30, 60);
  const result: Omit<ClipAnalysis, 'ffprobeMeta' | 'duration' | 'fps'> = await analyzeClip({ filePath: path, streamId: videoStream.index, fps, duration, ffmpegHwaccel });
  return { ffprobeMeta, duration, fps, ...result, thumbs: new Uint8Array(result.thumbs), frames: new Uint8Array(result.frames) };
}

/**
Checks every file in the batch list in the background as soon as it is added (loops, and whether it matches the others), two at a time,
and keeps the result until the file is removed. `getAnalysis` waits for (or starts) one file's check.
*/
export default function useBatchAnalysis({ paths, enabled, ffmpegHwaccel }: { paths: string[], enabled: boolean, ffmpegHwaccel: FfmpegHwAccel }) {
  const resultsRef = useRef(new Map<string, ClipAnalysis | Error>());
  const promisesRef = useRef(new Map<string, { promise: Promise<ClipAnalysis>, abortController: AbortController }>());
  // a copy of the results for rendering, updated at most a few times a second while files are being checked
  const [results, setResults] = useState<ReadonlyMap<string, ClipAnalysis | Error>>(new Map());
  const bump = useThrottledCallback(() => setResults(new Map(resultsRef.current)), 300);

  const getAnalysis = useCallback(async (path: string) => {
    const existing = promisesRef.current.get(path);
    if (existing != null) return existing.promise;
    const abortController = new AbortController();
    const promise = runQueued(async () => analyze(path, ffmpegHwaccel), abortController.signal);
    promisesRef.current.set(path, { promise, abortController });
    (async () => {
      let result: ClipAnalysis | Error;
      try {
        result = await promise;
      } catch (err) {
        if ((err as Error).name === 'AbortError') {
          if (promisesRef.current.get(path)?.promise === promise) promisesRef.current.delete(path);
          return;
        }
        console.warn('Failed to check file', path, err);
        result = err instanceof Error ? err : new Error(String(err));
      }
      if (promisesRef.current.get(path)?.promise !== promise) return; // removed meanwhile
      resultsRef.current.set(path, result);
      bump();
    })();
    return promise;
  }, [bump, ffmpegHwaccel]);

  // start checking new files (groups are not checked: they are already made of matching files), forget removed ones
  useEffect(() => {
    const known = new Set(paths);
    promisesRef.current.keys().filter((path) => !known.has(path)).forEach((path) => {
      promisesRef.current.get(path)?.abortController.abort();
      promisesRef.current.delete(path);
      resultsRef.current.delete(path);
    });
    if (!enabled) return;
    paths.filter((path) => !isFfconcatPath(path)).forEach((path) => {
      getAnalysis(path).catch(() => undefined);
    });
  }, [enabled, getAnalysis, paths]);

  useEffect(() => {
    const promises = promisesRef.current;
    return () => promises.forEach(({ abortController }) => abortController.abort());
  }, []);

  // what was found, for the list. The compatibility check compares each file with the most common format among the checked files
  const findings = useMemo(() => {
    const files = paths.flatMap((path) => {
      const result = results.get(path);
      return result != null && !(result instanceof Error) ? [[path, result] as const] : [];
    });
    const problems: Record<string, ConcatProblem[]> = files.length > 1 ? getConcatProblems(files, getListReferenceIndex(files)) : {};
    const toCheck = paths.filter((path) => !isFfconcatPath(path));
    return {
      byPath: new Map(files.map(([path, analysis]) => [path, { analysis, problems: problems[path] }])),
      failed: new Set(toCheck.filter((path) => results.get(path) instanceof Error)),
      checked: toCheck.filter((path) => results.has(path)).length,
      total: toCheck.length,
      loops: files.filter(([, analysis]) => analysis.loopLength != null).length,
      mismatching: Object.keys(problems).length,
      notCheckedForLoops: files.filter(([, analysis]) => !analysis.loopChecked && analysis.thumbs.length > 0).length,
    };
  }, [paths, results]);

  return { findings, getAnalysis };
}

export type BatchFindings = ReturnType<typeof useBatchAnalysis>['findings'];
