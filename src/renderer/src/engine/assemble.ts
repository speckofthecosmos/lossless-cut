// Assembly: turns pieces of files (whole files, windows of files, pictures) into a list of whole files that play or join back to back
// with stream copy, re-encoding only what has to be (see prepareConcatPieces), and exports such a list as one file.
// No UI. The app gives it its ffmpeg runner and its merge (concat demuxer, see useFfmpegOperations concatFiles).

import pMap from 'p-map';
import sum from 'lodash/sum';
import uniqBy from 'lodash/uniqBy';
import invariant from 'tiny-invariant';

import type { FFprobeStream } from '../../../common/ffprobe';
import { parseFfprobeDuration } from '../../../common/util';
import { getConcatInput, getConcatProblems, getConcatReencodeInputArgs, getConcatReencodeOutputArgs, getConcatReencodePlan, getConcatReencodeTarget, getConcatSegment, getLosslessEndTrim, getListReferenceIndex } from '../util/concat';
import type { FfconcatPart, PartHow } from '../util/ffconcat';
import { getRealVideoStreams } from '../util/streams';
import { basename, dirname, join } from '../util/path';

/** A piece of a file for a group of files (see prepareConcatPieces) */
export interface ConcatPiece {
  path: string,
  ffprobeMeta: { format: { duration?: string | undefined }, streams: FFprobeStream[] },
  /** Only this part of the file (seconds) */
  trim?: { start: number, end: number } | undefined,
  /** Stop reading the file here (seconds, concat demuxer outpoint): the file is already cut short like this */
  outpoint?: number | undefined,
  /** Where the piece comes from originally (kept in the group file, for telling the user and for ungrouping); `how`: how a part of a group was made from it */
  source?: { path: string, start: number, end: number, loopRemoved: boolean, how?: PartHow | undefined } | undefined,
  /** A picture held this many seconds (made into video) */
  still?: number | undefined,
}

export interface MergeOptions {
  ffmpegExperimental: boolean,
  preserveMovData: boolean,
  movFastStart: boolean,
  preserveMetadataOnMerge: boolean,
}

export interface AssemblerDeps {
  runFfmpegWithProgress: (a: { ffmpegArgs: string[], duration: number | undefined, onProgress: (p: number) => void }) => Promise<unknown>,
  /** The encoder and bitrate to re-encode like this file (smart cut's choice) */
  getCodecParams: (a: { path: string, fileDuration: number | undefined, streams: FFprobeStream[] }) => Promise<{ videoCodec: string, videoBitrate: number }>,
  pathExists: (path: string) => Promise<boolean>,
  mkdir: (path: string) => Promise<void>,
  /** Deletes a folder and what's in it */
  rm: (path: string) => Promise<void>,
  logCommand: (ffmpegArgs: string[]) => void,
  /** Joins whole files with the concat demuxer (stream copy) and the given map/codec args */
  concatFiles: (a: {
    paths: string[],
    outpoints: (number | undefined)[],
    outDir: string,
    outPath: string,
    outFormat: string | undefined,
    chapters: { start: number, end: number, name?: string | undefined }[] | undefined,
    metadataFromPath: string,
    includeAllStreams: boolean,
    streams: FFprobeStream[],
    mapStreamsArgs: string[],
    /** Display rotation to set on the video (degrees), if any */
    rotation?: number | undefined,
    onProgress: (p: number) => void,
  } & MergeOptions) => Promise<unknown>,
  shouldSkipExistingFile: (path: string) => Promise<boolean>,
}

export function createAssembler({ runFfmpegWithProgress, getCodecParams, pathExists, mkdir, rm, logCommand, concatFiles, shouldSkipExistingFile }: AssemblerDeps) {
  // Turns pieces of files into a list of whole files that can be played or joined back to back with stream copy (an ffconcat list):
  // a whole file that matches the others (the most common format) is used as it is, a piece that only cuts off the end of a file
  // without B-frames is the file with an outpoint, and anything else (a file that doesn't match, a piece cut out of the middle, B-frames)
  // is re-encoded to match, exactly, into `tmpDir` (with H.264 in MP4/MOV only those; otherwise all, see getConcatReencodePlan).
  // `copyWhole`: the files are already known to join (e.g. the parts of a group), so whole files are always used as they are.
  async function prepareConcatPieces({ pieces, tmpDir, copyWhole, onProgress, cache }: {
    pieces: ConcatPiece[],
    tmpDir: string,
    copyWhole: boolean,
    onProgress: (a: number) => void,
    /** Re-encoded pieces from earlier calls, by what they were made from (so that e.g. reordering doesn't re-encode them again) */
    cache?: Map<string, string> | undefined,
  }) {
    // pictures are always made into video, so they don't decide the format
    const fileEntries = uniqBy(pieces.filter((piece) => piece.still == null), 'path').map((piece) => [piece.path, piece] as const);
    if (fileEntries.length === 0) throw new Error('At least one video is needed');
    const referenceIndex = getListReferenceIndex(fileEntries);
    const problems = copyWhole ? {} : getConcatProblems(fileEntries, referenceIndex);
    const plan = getConcatReencodePlan({ files: fileEntries, problems, referenceIndex, outFormat: 'mp4', lossyMode: false });
    const referenceFile = fileEntries[referenceIndex]![1];

    // Files of a format that can't be joined with re-encoded files (plan.reencodeAll) are all re-encoded, but only if one has to be
    // (a picture, a piece cut out of a file, a file that doesn't match)
    const reencodeAll = plan.reencodeAll && pieces.some((piece) => piece.still != null || piece.trim != null || problems[piece.path] != null);
    const decisions = pieces.map((piece) => {
      if (piece.still != null) return { how: 'reencode-still' as const, outpoint: undefined };
      const isWhole = piece.trim == null;
      const matches = !reencodeAll && problems[piece.path] == null;
      // (`copyWhole`: except a part that was copied as it is, when the others are re-encoded)
      if (isWhole && ((copyWhole && !(reencodeAll && piece.source?.how === 'copy')) || matches)) return { how: 'copy' as const, outpoint: piece.outpoint };
      if (!isWhole && matches) {
        const endTrim = getLosslessEndTrim(piece.ffprobeMeta.streams, [piece.trim!]);
        if (endTrim != null && (piece.outpoint == null || endTrim <= piece.outpoint)) return { how: 'copy' as const, outpoint: endTrim };
      }
      let how: PartHow = 'reencode-cut';
      if (problems[piece.path] != null) how = 'reencode-mismatch';
      else if (reencodeAll && isWhole) how = 'reencode-all';
      return { how, outpoint: undefined };
    });

    // the encoder: like smart cut, the reference file's codec; libx264 when only some files are re-encoded (see getConcatReencodePlan)
    let videoEncoder: { codec: string, bitrate: number } | undefined;
    const [videoStream] = getRealVideoStreams(referenceFile.ffprobeMeta.streams);
    if (videoStream != null) {
      const { videoCodec, videoBitrate } = await getCodecParams({ path: referenceFile.path, fileDuration: parseFfprobeDuration(referenceFile.ffprobeMeta.format.duration), streams: [videoStream] });
      videoEncoder = { codec: plan.reencodeAll ? videoCodec : 'libx264', bitrate: videoBitrate };
    }
    // a file that is already cut short (outpoint, e.g. a part of a group without its repeated loop) is re-encoded only up to there
    const getTrim = ({ trim, outpoint }: ConcatPiece) => (outpoint != null ? { start: trim?.start ?? 0, end: Math.min(trim?.end ?? Infinity, outpoint) } : trim);
    const inputs = pieces.map((piece) => (piece.still != null
      ? { ...getConcatInput(piece), kind: 'still' as const, duration: piece.still, trim: undefined }
      : { ...getConcatInput(piece), trim: getTrim(piece) }));
    const target = getConcatReencodeTarget({ inputs: [getConcatInput(referenceFile), ...inputs], videoEncoder });

    const getCacheKey = (i: number) => JSON.stringify({ path: inputs[i]!.path, trim: inputs[i]!.trim, still: pieces[i]!.still, target, matchReference: plan.reencodeAll ? undefined : plan.matchReference });
    const cachedPaths = new Map<number, string>();
    if (cache != null) {
      await pMap(decisions.flatMap((decision, i) => (decision.how !== 'copy' ? [i] : [])), async (i) => {
        const cachedPath = cache.get(getCacheKey(i));
        if (cachedPath != null && await pathExists(cachedPath)) cachedPaths.set(i, cachedPath);
      }, { concurrency: 4 });
    }
    const reencodeIndexes = decisions.flatMap((decision, i) => (decision.how !== 'copy' && !cachedPaths.has(i) ? [i] : []));
    const segmentDurations = inputs.map((input) => getConcatSegment({ input, target }).duration);
    const reencodeDuration = sum(reencodeIndexes.map((i) => segmentDurations[i]!)) || 1;
    const progresses = inputs.map(() => 0);
    if (reencodeIndexes.length > 0) await mkdir(tmpDir);

    const reencodedPaths = new Map(await pMap(reencodeIndexes, async (i) => {
      const input = inputs[i]!;
      const name = basename(input.path).replace(/\.[^.]*$/, '');
      const tmpPath = join(tmpDir, `${String(i).padStart(5, '0')}-${name}-${Date.now()}.${plan.reencodeAll ? 'mkv' : 'mp4'}`);
      const ffmpegArgs = getConcatReencodeInputArgs({ input, target, outPath: tmpPath, matchReference: plan.reencodeAll ? undefined : plan.matchReference });
      logCommand(ffmpegArgs);
      await runFfmpegWithProgress({
        ffmpegArgs,
        duration: segmentDurations[i],
        onProgress: (progress) => {
          progresses[i] = progress;
          onProgress(sum(progresses.map((p, j) => p * segmentDurations[j]!)) / reencodeDuration);
        },
      });
      cache?.set(getCacheKey(i), tmpPath);
      return [i, tmpPath] as const;
    }, { concurrency: 2 }));
    cachedPaths.forEach((path, i) => reencodedPaths.set(i, path));

    const entries: FfconcatPart[] = pieces.map((piece, i) => {
      const { how, outpoint } = decisions[i]!;
      const fileDuration = parseFfprobeDuration(piece.ffprobeMeta.format.duration) ?? 0;
      const reencodedPath = reencodedPaths.get(i);
      return {
        path: reencodedPath ?? piece.path,
        duration: reencodedPath != null ? segmentDurations[i] : Math.min(fileDuration, outpoint ?? Infinity),
        ...(reencodedPath == null && outpoint != null && { outpoint }),
        ...(piece.source != null && { source: { ...piece.source, how } }),
      };
    });
    return { entries, target, plan, reencodeAll };
  }

  // Exports pieces of the parts of a group (e.g. the segments of an opened series, in their order) as one file: the parts that are
  // used whole are stream copied, pieces cut out of a part are re-encoded exactly (or end-trimmed losslessly), and the audio is encoded once.
  // `tracks`: whether to keep the video and the audio (a group has one of each); `rotation`: display rotation to set (degrees)
  async function exportGroupPieces({ pieces, outPath, outFormat, chapters, onProgress, tracks, rotation, ...rest }: {
    pieces: ConcatPiece[],
    outPath: string,
    outFormat: string | undefined,
    chapters: { start: number, end: number, name?: string | undefined }[] | undefined,
    onProgress: (a: number) => void,
    tracks: { video: boolean, audio: boolean },
    rotation: number | undefined,
  } & MergeOptions) {
    const [firstPiece] = pieces;
    invariant(firstPiece != null);
    if (await shouldSkipExistingFile(outPath)) return;
    const outDir = dirname(outPath);
    const tmpDir = join(outDir, `llc-export-${Date.now()}`);
    try {
      const reencodeShare = pieces.some((piece) => piece.trim != null) ? 0.5 : 0;
      const { entries, target, reencodeAll } = await prepareConcatPieces({ pieces, tmpDir, copyWhole: true, onProgress: (p) => onProgress(p * reencodeShare) });
      // the parts of a group that were all re-encoded have PCM audio (see getConcatReencodeInputArgs), which MP4/MOV players often don't play
      const audio = target.audio != null && target.audio.codec.startsWith('pcm') && outFormat != null && ['mp4', 'mov', 'ipod'].includes(outFormat)
        ? { ...target.audio, codec: 'aac', bitrate: 192000 } : target.audio;
      const outputTarget = { video: tracks.video ? target.video : undefined, audio: tracks.audio ? audio : undefined };
      await concatFiles({
        ...rest,
        paths: entries.map((entry) => entry.path),
        outpoints: entries.map((entry) => entry.outpoint),
        outDir,
        outPath,
        outFormat,
        chapters,
        metadataFromPath: firstPiece.source?.path ?? firstPiece.path,
        includeAllStreams: false,
        streams: firstPiece.ffprobeMeta.streams,
        mapStreamsArgs: getConcatReencodeOutputArgs(outputTarget, { resyncAudio: !reencodeAll, outFormat }),
        rotation,
        onProgress: (p) => onProgress(reencodeShare + p * (1 - reencodeShare)),
      });
    } finally {
      await rm(tmpDir).catch((err: unknown) => console.error('Failed to delete', tmpDir, err));
    }
  }

  return { prepareConcatPieces, exportGroupPieces };
}
