import type { FFprobeStream } from '../../../common/ffprobe';
import { formatFfmpegNumber, parseFfprobeDuration } from '../../../common/util';
import { getAudioStreams, getRealVideoStreams } from './streams';


export type ConcatProblemValue = string | number | undefined;

export type ConcatProblem = {
  index: number,
} & ({
  type: 'extraneous' | 'missing' | 'hidden_frames',
} | {
  type: 'parameter_mismatch',
  key: string,
  values: [ConcatProblemValue, ConcatProblemValue],
});

/** Display rotation in degrees (0, 90, 180 or 270) */
export function getStreamRotation(stream: Pick<FFprobeStream, 'side_data_list'>) {
  const rotation = stream.side_data_list?.find((sideData) => sideData.rotation != null)?.rotation ?? 0;
  return ((Math.round(rotation) % 360) + 360) % 360;
}

// avg_frame_rate is not checked, because it often differs slightly between files that merge fine https://github.com/mifi/lossless-cut/issues/2759
const concatParameterKeys = ['codec_name', 'width', 'height', 'pix_fmt', 'level', 'profile', 'sample_fmt', 'r_frame_rate', 'time_base'] as const;

function parseRate(rate: string | undefined) {
  const match = rate?.match(/^(\d+)(?:\/(\d+))?$/);
  if (!match) return undefined;
  const value = parseInt(match[1]!, 10) / (match[2] != null ? parseInt(match[2], 10) : 1);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Sample (pixel) aspect ratio, e.g. 4/3 for anamorphic video; 1 (square) when unknown */
const getSampleAspectRatio = (stream: Pick<FFprobeStream, 'sample_aspect_ratio'>) => parseRate(stream.sample_aspect_ratio?.replace(':', '/')) ?? 1;

function parseIntOrUndefined(str: string | undefined) {
  if (str == null) return undefined;
  const num = parseInt(str, 10);
  return Number.isNaN(num) ? undefined : num;
}

/**
Whether the file has more video frames than it plays, i.e. its edit list hides some (e.g. a file that was cut with stream copy away from a keyframe).
A stream copy merge ignores the edit list, so the hidden frames would be shown.
*/
export function hasHiddenFrames(stream: Pick<FFprobeStream, 'codec_type' | 'nb_frames' | 'duration' | 'r_frame_rate'>) {
  const frameRate = parseRate(stream.r_frame_rate);
  const numFrames = parseIntOrUndefined(stream.nb_frames);
  const duration = Number.parseFloat(stream.duration);
  if (stream.codec_type !== 'video' || frameRate == null || numFrames == null || !Number.isFinite(duration)) return false;
  return numFrames > Math.round(duration * frameRate) + 1;
}

const getStreamsSignature = (streams: FFprobeStream[]) => JSON.stringify(streams.map((stream) => [
  stream.codec_type,
  ...concatParameterKeys.map((key) => stream[key]),
  stream.codec_type === 'video' ? getStreamRotation(stream) : undefined,
  stream.codec_type === 'video' ? getSampleAspectRatio(stream) : undefined,
  hasHiddenFrames(stream),
]));

/**
Index of the file to compare the others with: the format (same streams and parameters) that has the largest total duration,
so that one odd file doesn't make all the others look mismatched. On a tie, the earliest file wins.
*/
export function getConcatReferenceIndex(files: (readonly [string, { ffprobeMeta: { streams: FFprobeStream[], format: { duration?: string | undefined } } }])[]) {
  const signatures = files.map(([, { ffprobeMeta }]) => getStreamsSignature(ffprobeMeta.streams));
  const durations = new Map<string, number>();
  files.forEach(([, { ffprobeMeta }], i) => durations.set(signatures[i]!, (durations.get(signatures[i]!) ?? 0) + (parseFfprobeDuration(ffprobeMeta.format.duration) ?? 0)));
  let referenceIndex = 0;
  signatures.forEach((signature, i) => {
    if (durations.get(signature)! > durations.get(signatures[referenceIndex]!)!) referenceIndex = i;
  });
  return referenceIndex;
}

/**
The reference for a list of clips put together by hand (the edit list, groups): the format that most clips share (on a tie, the one with
the most footage, then the earliest). When no two clips share a format, the first clip's, because the first clip is what the user put first,
not the longest one (which could be e.g. a single portrait clip among landscape ones).
*/
export function getListReferenceIndex(files: (readonly [string, { ffprobeMeta: { streams: FFprobeStream[], format: { duration?: string | undefined } } }])[]) {
  const signatures = files.map(([, { ffprobeMeta }]) => getStreamsSignature(ffprobeMeta.streams));
  const stats = new Map<string, { count: number, duration: number }>();
  files.forEach(([, { ffprobeMeta }], i) => {
    const stat = stats.get(signatures[i]!) ?? { count: 0, duration: 0 };
    stats.set(signatures[i]!, { count: stat.count + 1, duration: stat.duration + (parseFfprobeDuration(ffprobeMeta.format.duration) ?? 0) });
  });
  let referenceIndex = 0;
  signatures.forEach((signature, i) => {
    const stat = stats.get(signature)!;
    const best = stats.get(signatures[referenceIndex]!)!;
    if (stat.count > best.count || (stat.count === best.count && stat.count > 1 && stat.duration > best.duration)) referenceIndex = i;
  });
  return referenceIndex;
}

/**
Checks whether the files can be merged losslessly (concat demuxer with stream copy), by comparing each stream
of every file with the stream at the same index of the reference file (by default the first file).
Returns the problems of each file (keyed by path). Files without problems are not included.
*/
export function getConcatProblems(files: (readonly [string, { ffprobeMeta: { streams: FFprobeStream[] } }])[], referenceIndex = 0) {
  const problems: Record<string, ConcatProblem[]> = {};

  const firstFile = files[referenceIndex];
  if (firstFile == null) return problems;
  const [, firstFileMeta] = firstFile;
  const allFilesExceptFirstFile = files.filter((_file, i) => i !== referenceIndex);

  function addProblem(path: string, error: ConcatProblem) {
    problems[path] ??= [];
    problems[path].push(error);
  }

  files.forEach(([path, { ffprobeMeta: { streams } }]) => {
    streams.forEach((stream) => {
      if (hasHiddenFrames(stream)) addProblem(path, { type: 'hidden_frames', index: stream.index });
    });
  });

  allFilesExceptFirstFile.forEach(([path, { ffprobeMeta: { streams } }]) => {
    streams.forEach((stream, i) => {
      const referenceStream = firstFileMeta.ffprobeMeta.streams[i];
      if (!referenceStream) {
        addProblem(path, { type: 'extraneous', index: stream.index });
        return;
      }
      // check all these parameters
      concatParameterKeys.forEach((key) => {
        const val = stream[key];
        const referenceVal = referenceStream[key];
        if (val !== referenceVal) {
          addProblem(path, { type: 'parameter_mismatch', index: stream.index, key, values: [referenceVal, val] });
        }
      });
      // a rotation (display matrix) is not applied per file when merging, so a rotated file would play sideways
      if (stream.codec_type === 'video' && getStreamRotation(stream) !== getStreamRotation(referenceStream)) {
        addProblem(path, { type: 'parameter_mismatch', index: stream.index, key: 'rotation', values: [getStreamRotation(referenceStream), getStreamRotation(stream)] });
      }
      // nor is the pixel shape: the merged file shows every file with the first file's
      if (stream.codec_type === 'video' && getSampleAspectRatio(stream) !== getSampleAspectRatio(referenceStream)) {
        addProblem(path, { type: 'parameter_mismatch', index: stream.index, key: 'sample_aspect_ratio', values: [referenceStream.sample_aspect_ratio ?? '1:1', stream.sample_aspect_ratio ?? '1:1'] });
      }
    });
    // a file that lacks a track of the first file (e.g. no audio) leaves a gap in that track, so the tracks go out of sync
    firstFileMeta.ffprobeMeta.streams.slice(streams.length).forEach((referenceStream) => {
      addProblem(path, { type: 'missing', index: referenceStream.index });
    });
  });
  return problems;
}


/**
One input of a re-encoded merge.
`kind: 'media'` is an audio/video file; `kind: 'still'` is a picture held for `duration` seconds (made into video, with silence).
*/
export interface ConcatInput {
  kind: 'media' | 'still',
  path: string,
  /** Seconds */
  duration: number,
  /** Only use this part of the input (seconds) */
  trim?: { start: number, end: number } | undefined,
  video?: {
    width: number,
    height: number,
    /** e.g. "32:27" */
    sampleAspectRatio?: string | undefined,
    rotation: number,
    /** e.g. "30000/1001" */
    frameRate?: string | undefined,
    pixFmt?: string | undefined,
  } | undefined,
  audio?: {
    sampleRate?: number | undefined,
    channelLayout?: string | undefined,
    channels?: number | undefined,
    codec: string,
    bitrate?: number | undefined,
  } | undefined,
}

export interface ConcatReencodeTarget {
  video?: {
    width: number,
    height: number,
    frameRate: string,
    pixFmt: string,
    codec: string,
    bitrate?: number | undefined,
  } | undefined,
  audio?: {
    sampleRate: number,
    channelLayout: string,
    codec: string,
    bitrate?: number | undefined,
  } | undefined,
}

const isValidFrameRate = (rate: string | undefined) => {
  const value = parseRate(rate);
  return value != null && value <= 240;
};

/** The merge only uses the first video and the first audio track of each file. */
export function getConcatInput({ path, ffprobeMeta: { format, streams } }: { path: string, ffprobeMeta: { format: { duration?: string | undefined }, streams: FFprobeStream[] } }): ConcatInput {
  const [videoStream] = getRealVideoStreams(streams);
  const [audioStream] = getAudioStreams(streams);

  return {
    kind: 'media',
    path,
    duration: parseFfprobeDuration(format.duration) ?? 0,
    ...(videoStream?.width != null && videoStream.height != null && {
      video: {
        width: videoStream.width,
        height: videoStream.height,
        sampleAspectRatio: videoStream.sample_aspect_ratio,
        rotation: getStreamRotation(videoStream),
        // r_frame_rate can be very high for some variable frame rate files
        frameRate: [videoStream.r_frame_rate, videoStream.avg_frame_rate].find((rate) => isValidFrameRate(rate)),
        pixFmt: videoStream.pix_fmt,
      },
    }),
    ...(audioStream != null && {
      audio: {
        sampleRate: parseIntOrUndefined(audioStream.sample_rate),
        channelLayout: audioStream.channel_layout,
        channels: audioStream.channels,
        codec: audioStream.codec_name,
        bitrate: parseIntOrUndefined(audioStream.bit_rate),
      },
    }),
  };
}

const roundToEven = (value: number) => Math.max(2, Math.round(value / 2) * 2);

/**
The merged file gets the parameters of the first input that has video (size, frame rate, pixel format) and the first input that has audio (sample rate, channel layout, codec).
The video encoder is chosen by the caller (like smart cut does).
*/
export function getConcatReencodeTarget({ inputs, videoEncoder }: {
  inputs: ConcatInput[],
  videoEncoder: { codec: string, bitrate?: number | undefined } | undefined,
}): ConcatReencodeTarget {
  const video = inputs.find((input) => input.video != null)?.video;
  const audio = inputs.find((input) => input.audio != null)?.audio;

  let videoTarget: ConcatReencodeTarget['video'];
  if (video != null && videoEncoder != null) {
    const sar = parseRate(video.sampleAspectRatio?.replace(':', '/')) ?? 1;
    // display size: apply sample aspect ratio and rotation
    const width = roundToEven(video.width * sar);
    const height = roundToEven(video.height);
    const rotated = video.rotation === 90 || video.rotation === 270;
    videoTarget = {
      width: rotated ? height : width,
      height: rotated ? width : height,
      frameRate: video.frameRate ?? '30',
      pixFmt: video.pixFmt ?? 'yuv420p',
      ...videoEncoder,
    };
  }

  return {
    video: videoTarget,
    audio: audio != null ? {
      sampleRate: audio.sampleRate ?? 48000,
      channelLayout: audio.channelLayout ?? (audio.channels === 1 ? 'mono' : 'stereo'),
      codec: audio.codec,
      bitrate: audio.bitrate,
    } : undefined,
  };
}

/** Length of the input in the merged file (seconds). With video, it is rounded to whole frames, so that the audio and video of each input end at the same time. */
export function getConcatSegment({ input, target }: { input: ConcatInput, target: ConcatReencodeTarget }) {
  const duration = input.trim != null ? input.trim.end - input.trim.start : input.duration;
  const frameRate = parseRate(target.video?.frameRate);
  if (frameRate == null) return { duration, numFrames: undefined };
  const numFrames = Math.max(1, Math.round(duration * frameRate));
  return { duration: numFrames / frameRate, numFrames };
}

/**
ffmpeg args that convert one input to an intermediate Matroska file with the target parameters:
video scaled to fit and padded, at the target frame rate (variable frame rate is made constant), rotation applied,
audio resampled to the target format as PCM, with silence (or black video) generated for a missing track, and both tracks cut/padded to exactly the same length.
PCM is used so that the intermediate files can be joined without the gaps that encoder padding (e.g. AAC priming samples) would cause at every join.
All intermediate files are encoded with the same encoder and parameters, so their video can be joined with stream copy.
*/
export function getConcatReencodeInputArgs({ input, target, outPath, matchReference }: {
  input: ConcatInput,
  target: ConcatReencodeTarget,
  outPath: string,
  /** When re-encoding only the files that don't match: the file is made to join the stream-copied ones instead (see getConcatReencodePlan) */
  matchReference?: { videoArgs: string[], timescale: number | undefined } | undefined,
}) {
  const { duration, numFrames } = getConcatSegment({ input, target });
  const durationStr = formatFfmpegNumber(duration);

  const filters: string[] = [];
  const outputArgs: string[] = [];

  if (target.video) {
    const { width, height, frameRate, pixFmt, codec, bitrate } = target.video;
    const size = `${width}x${height}`;
    const trimFilter = `trim=end_frame=${numFrames}`;
    if (input.video) {
      const sar = parseRate(input.video.sampleAspectRatio?.replace(':', '/'));
      filters.push(`[0:v:0]${[
        // make pixels square first, so that the aspect ratio is kept when fitting
        ...(sar != null && sar !== 1 ? ['scale=w=\'iw*sar\':h=ih'] : []),
        `scale=${width}:${height}:force_original_aspect_ratio=decrease`,
        `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
        'setsar=1',
        `fps=${frameRate}:start_time=0`,
        `format=${pixFmt}`,
        // if the video is shorter than the audio, hold the last frame
        `tpad=stop_mode=clone:stop_duration=${durationStr}`,
        trimFilter,
      ].join(',')}[v]`);
    } else {
      filters.push(`color=c=black:s=${size}:r=${frameRate},format=${pixFmt},${trimFilter}[v]`);
    }
    outputArgs.push('-map', '[v]', '-c:v', codec, ...(bitrate != null ? ['-b:v', String(bitrate)] : []), ...(matchReference?.videoArgs ?? []));
  }

  if (target.audio) {
    const { sampleRate, channelLayout } = target.audio;
    const trimFilter = `atrim=end_sample=${Math.round(duration * sampleRate)}`;
    if (input.audio) {
      // async/first_pts: fill gaps (e.g. audio starting later than video) with silence, so the audio stays in sync
      filters.push(`[0:a:0]aresample=${sampleRate}:async=1:first_pts=0,aformat=channel_layouts=${channelLayout},apad,${trimFilter}[a]`);
    } else {
      filters.push(`anullsrc=r=${sampleRate}:cl=${channelLayout},${trimFilter}[a]`);
    }
    // when matching the stream-copied files, the audio must have their codec, because the concat demuxer decodes all files' audio with one decoder
    if (matchReference) outputArgs.push('-map', '[a]', '-c:a', target.audio.codec, ...(target.audio.bitrate != null ? ['-b:a', String(target.audio.bitrate)] : []));
    else outputArgs.push('-map', '[a]', '-c:a', 'pcm_s24le');
  }

  return [
    '-hide_banner',
    ...(input.trim != null ? ['-ss', formatFfmpegNumber(input.trim.start), '-t', formatFfmpegNumber(input.trim.end - input.trim.start)] : []),
    // a picture: repeat it for the whole duration
    ...(input.kind === 'still' ? ['-loop', '1', '-framerate', target.video?.frameRate ?? '30', '-t', durationStr] : []),
    '-i', input.path,
    '-filter_complex', filters.join(';'),
    ...outputArgs,
    ...(matchReference
      ? [...(matchReference.timescale != null ? ['-video_track_timescale', String(matchReference.timescale)] : []), '-f', 'mp4']
      : ['-f', 'matroska']),
    '-y', outPath,
  ];
}

const movencFormats = new Set(['mov', 'mp4']);

/**
Map/codec args for joining the intermediate files (concat demuxer is input 0): video is copied, audio is encoded once for the whole file.
`resyncAudio`: place the audio by its timestamps (fill gaps, drop overlaps), needed when stream-copied files are joined, because each of their AAC tracks starts with encoder priming samples.
Gaps and overlaps over 1 ms are corrected at once (min_hard_comp), not the default 100 ms: a file cut short with outpoint ends on a whole AAC frame, up to 21 ms into the next file's time.
*/
export function getConcatReencodeOutputArgs(target: ConcatReencodeTarget, { resyncAudio = false, outFormat }: { resyncAudio?: boolean, outFormat?: string | undefined } = {}) {
  return [
    // Apple players only play HEVC in MP4/MOV with the hvc1 tag (ffmpeg's default is hev1)
    ...(target.video ? ['-map', '0:v:0', '-c:v', 'copy', ...(/hevc|265/.test(target.video.codec) && outFormat != null && movencFormats.has(outFormat) ? ['-tag:v', 'hvc1'] : [])] : []),
    ...(target.audio ? ['-map', '0:a:0', ...(resyncAudio ? ['-af', 'aresample=async=1:min_hard_comp=0.001:first_pts=0'] : []), '-c:a', target.audio.codec, ...(target.audio.bitrate != null ? ['-b:a', String(target.audio.bitrate)] : [])] : []),
  ];
}

/**
If only the end of the file is to be cut off (one kept range, from the start), it can be done without re-encoding, with the concat demuxer's
outpoint: returns where to stop (seconds). That is frame-exact only for video without B-frames (with B-frames, frames after the cut are kept)
and with a constant frame rate of at most 60 (the kept range is in whole frames of it).
*/
export function getLosslessEndTrim(streams: FFprobeStream[], keepRanges: { start: number, end: number }[]) {
  const [range] = keepRanges;
  const [videoStream] = getRealVideoStreams(streams);
  if (keepRanges.length !== 1 || range?.start !== 0 || videoStream == null) return undefined;
  const frameRate = parseRate(videoStream.avg_frame_rate);
  // (loop detection reads at most 60 frames per second, so above that the range isn't on this file's frames)
  if (videoStream.has_b_frames !== 0 || videoStream.r_frame_rate !== videoStream.avg_frame_rate || frameRate == null || frameRate > 60) return undefined;
  // just before the first frame to drop, so that rounding to microseconds can't keep it. Not earlier: the concat demuxer
  // starts the next file where this one stops (from the file's start time, which AAC priming can make negative)
  return range.end - 0.000001;
}

const x264Profiles: Record<string, string> = {
  Baseline: 'baseline',
  'Constrained Baseline': 'baseline',
  Main: 'main',
  High: 'high',
  'High 10': 'high10',
  'High 4:2:2': 'high422',
  'High 4:4:4 Predictive': 'high444',
};

export type ConcatReencodePlan = {
  referenceIndex: number,
} & ({
  reencodeAll: false,
  /** the files to re-encode (those that don't match the reference, and those in `loopReencodePaths`); the others are stream copied */
  reencodePaths: string[],
  /** the files that match the reference but are re-encoded to cut out a repeated loop exactly */
  loopReencodePaths: string[],
  /** files whose repeated loop is cut off their end without re-encoding: where to stop (seconds, for the concat demuxer's outpoint) */
  endTrims: Record<string, number>,
  /** extra encoder args so that the re-encoded files join the stream-copied ones (see getConcatReencodeInputArgs) */
  matchReference: { videoArgs: string[], timescale: number | undefined },
} | {
  reencodeAll: true,
  reason: 'notH264' | 'outFormat' | 'rotation' | 'audioCodec' | 'streamLayout' | 'lossyMode',
});

/**
Decides whether a re-encoded merge can stream copy the files that match the reference (majority) format and re-encode only the others.
This works for H.264 in MP4/MOV: the concat demuxer puts each file's own parameter sets (SPS/PPS) in front of its keyframes,
and the re-encoded files are encoded with libx264 to the reference's profile, level, size, frame rate and pixel format,
with their own parameter set id (sps-id), so they don't replace the copied files' ones in decoders that keep them by id.
Otherwise (other codecs, rotated or non-square-pixel reference, other output formats), all files are re-encoded.
*/
export function getConcatReencodePlan({ files, problems, referenceIndex, outFormat, lossyMode, keepRangesByPath = {} }: {
  files: (readonly [string, { ffprobeMeta: { streams: FFprobeStream[] } }])[],
  problems: Record<string, ConcatProblem[]>,
  referenceIndex: number,
  outFormat: string | undefined,
  lossyMode: boolean,
  /** The parts of each file to keep (seconds, in play order), e.g. to leave out a repeated loop */
  keepRangesByPath?: Record<string, { start: number, end: number }[] | undefined>,
}): ConcatReencodePlan {
  const [, { ffprobeMeta: { streams } }] = files[referenceIndex]!;
  const [videoStream] = getRealVideoStreams(streams);
  const [audioStream] = getAudioStreams(streams);
  const reencodeAll = (reason: Extract<ConcatReencodePlan, { reencodeAll: true }>['reason']) => ({ referenceIndex, reencodeAll: true as const, reason });

  if (lossyMode) return reencodeAll('lossyMode');
  if (videoStream?.codec_name !== 'h264') return reencodeAll('notH264');
  if (outFormat == null || !movencFormats.has(outFormat)) return reencodeAll('outFormat');
  const sar = parseRate(videoStream.sample_aspect_ratio?.replace(':', '/'));
  if (getStreamRotation(videoStream) !== 0 || (sar != null && sar !== 1)) return reencodeAll('rotation');
  if (audioStream != null && audioStream.codec_name !== 'aac') return reencodeAll('audioCodec');
  // the concat demuxer matches streams by index, and the re-encoded files have video first, then audio
  if (videoStream.index !== 0 || (audioStream != null && audioStream.index !== 1)) return reencodeAll('streamLayout');

  const endTrims: Record<string, number> = {};
  const loopReencodePaths: string[] = [];
  files.forEach(([path, { ffprobeMeta }]) => {
    const keepRanges = keepRangesByPath[path];
    if (keepRanges == null || problems[path] != null) return;
    const endTrim = getLosslessEndTrim(ffprobeMeta.streams, keepRanges);
    if (endTrim != null) endTrims[path] = endTrim;
    else loopReencodePaths.push(path);
  });

  const profile = x264Profiles[videoStream.profile];
  return {
    referenceIndex,
    reencodeAll: false,
    reencodePaths: files.flatMap(([path]) => (problems[path] != null || loopReencodePaths.includes(path) ? [path] : [])),
    loopReencodePaths,
    endTrims,
    matchReference: {
      videoArgs: [
        ...(profile != null ? ['-profile:v', profile] : []),
        ...(videoStream.level != null && videoStream.level > 0 ? ['-level:v', String(videoStream.level)] : []),
        // like smart cut: no B-frames if the copied files have none
        ...(videoStream.has_b_frames === 0 ? ['-bf', '0'] : []),
        '-x264-params', 'sps-id=1',
      ],
      timescale: parseRate(videoStream.time_base) != null ? Math.round(1 / parseRate(videoStream.time_base)!) : undefined,
    },
  };
}
