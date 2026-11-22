import type { FFprobeStream } from '../../../common/ffprobe';
import { formatFfmpegNumber, parseFfprobeDuration } from '../../../common/util';
import { getAudioStreams, getRealVideoStreams } from './streams';


export type ConcatProblemValue = string | number | undefined;

export type ConcatProblem = {
  index: number,
} & ({
  type: 'extraneous' | 'missing',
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

/**
Checks whether the files can be merged losslessly (concat demuxer with stream copy), by comparing each stream
of every file with the stream at the same index of the first file.
Returns the problems of each file (keyed by path). Files without problems are not included.
*/
export function getConcatProblems(files: (readonly [string, { ffprobeMeta: { streams: FFprobeStream[] } }])[]) {
  const problems: Record<string, ConcatProblem[]> = {};

  const [firstFile, ...allFilesExceptFirstFile] = files;
  if (firstFile == null) return problems;
  const [, firstFileMeta] = firstFile;

  function addProblem(path: string, error: ConcatProblem) {
    problems[path] ??= [];
    problems[path].push(error);
  }

  allFilesExceptFirstFile.forEach(([path, { ffprobeMeta: { streams } }]) => {
    streams.forEach((stream, i) => {
      const referenceStream = firstFileMeta.ffprobeMeta.streams[i];
      if (!referenceStream) {
        addProblem(path, { type: 'extraneous', index: stream.index });
        return;
      }
      // check all these parameters
      // avg_frame_rate is not checked, because it often differs slightly between files that merge fine https://github.com/mifi/lossless-cut/issues/2759
      (['codec_name', 'width', 'height', 'pix_fmt', 'level', 'profile', 'sample_fmt', 'r_frame_rate', 'time_base'] as const).forEach((key) => {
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
`kind: 'media'` is an audio/video file. Other kinds (e.g. a still image held for `duration` seconds) can be added later.
*/
export interface ConcatInput {
  kind: 'media',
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

function parseIntOrUndefined(str: string | undefined) {
  if (str == null) return undefined;
  const num = parseInt(str, 10);
  return Number.isNaN(num) ? undefined : num;
}

function parseRate(rate: string | undefined) {
  const match = rate?.match(/^(\d+)(?:\/(\d+))?$/);
  if (!match) return undefined;
  const value = parseInt(match[1]!, 10) / (match[2] != null ? parseInt(match[2], 10) : 1);
  return Number.isFinite(value) && value > 0 ? value : undefined;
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
export function getConcatReencodeInputArgs({ input, target, outPath }: { input: ConcatInput, target: ConcatReencodeTarget, outPath: string }) {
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
    outputArgs.push('-map', '[v]', '-c:v', codec, ...(bitrate != null ? ['-b:v', String(bitrate)] : []));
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
    outputArgs.push('-map', '[a]', '-c:a', 'pcm_s24le');
  }

  return [
    '-hide_banner',
    ...(input.trim != null ? ['-ss', formatFfmpegNumber(input.trim.start), '-t', formatFfmpegNumber(input.trim.end - input.trim.start)] : []),
    '-i', input.path,
    '-filter_complex', filters.join(';'),
    ...outputArgs,
    '-f', 'matroska', '-y', outPath,
  ];
}

/** Map/codec args for joining the intermediate files (concat demuxer is input 0): video is copied, audio is encoded once for the whole file. */
export function getConcatReencodeOutputArgs(target: ConcatReencodeTarget) {
  return [
    ...(target.video ? ['-map', '0:v:0', '-c:v', 'copy'] : []),
    ...(target.audio ? ['-map', '0:a:0', '-c:a', target.audio.codec, ...(target.audio.bitrate != null ? ['-b:a', String(target.audio.bitrate)] : [])] : []),
  ];
}
