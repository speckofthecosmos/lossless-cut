import { join } from 'node:path';
import { access } from 'node:fs/promises';
import readline from 'node:readline';
import stringToStream from 'string-to-stream';
import type { Options as ExecaOptions, ResultPromise } from 'execa';
import { execa } from 'execa';
import assert from 'node:assert';
import type { Readable } from 'node:stream';
// eslint-disable-next-line import-js/no-extraneous-dependencies
import { app, clipboard, ClipboardItem, nativeImage } from 'electron';

import { platform, arch, isWindows, isLinux } from './util.js';
import type { AudioStreamInfo, CaptureFormat, FfmpegHwAccel } from '../common/types.js';
import type { FFprobeFormat } from '../common/ffprobe.js';
import isDev from './isDev.js';
import logger from './logger.js';
import { parseFfmpegProgressLine } from './progress.js';
import { formatFfmpegNumber, getFixChannelLayoutFilter, getHwaccelArgs, getInputArgs, parseFfprobeDuration } from '../common/util.js';
import { getFfmpegJpegQuality, parseBlackDetectLine, parseSilenceDetectLine } from './ffmpegUtil.js';
import { throwIfDisabledNetworking } from './networking.js';
import { findLoop, loopThumbHeight, loopThumbWidth, maxLoopDetectDuration } from '../common/loopDetect.js';


// cannot use process.kill: https://github.com/sindresorhus/execa/issues/1177
const runningFfmpegs = new Set<{
  process: ResultPromise<Omit<ExecaOptions, 'encoding'> & { encoding: 'buffer' }>,
  abortController: AbortController,
}>();
// setInterval(() => console.log(runningFfmpegs.size), 1000);

// Only the bundled FFmpeg version (see script/downloadFfmpeg.ts) is supported, also when using a custom FFmpeg path.
// Don't add code for compatibility with older versions. Older versions are not blocked, but may not work correctly.
let customFfPath: string | undefined;

// Note that this does not work on MAS because of sandbox restrictions
export function setCustomFfPath(path: string | undefined) {
  customFfPath = path;
}

function escapeCliArg(arg: string) {
  if (isWindows) {
    // https://github.com/mifi/lossless-cut/issues/2151
    return /[\s"&<>^|]/.test(arg) ? `"${arg.replaceAll('"', '""')}"` : arg;
  }
  return /[^\w-]/.test(arg) ? `'${arg.replaceAll("'", '\'"\'"\'')}'` : arg;
}

export type FfCommand = 'ffmpeg' | 'ffprobe';

export function getFfCommandLine(cmd: FfCommand, args: readonly string[]) {
  return `${cmd} ${args.map((arg) => escapeCliArg(arg)).join(' ')}`;
}

function getFfPath(cmd: FfCommand) {
  const exeName = isWindows ? `${cmd}.exe` : cmd;

  if (customFfPath) return join(customFfPath, exeName);

  if (app.isPackaged) {
    return join(process.resourcesPath, exeName);
  }

  // local dev
  return join(
    'ffmpeg',
    `${platform}-${arch}`,
    ...(isWindows || isLinux ? ['lib'] : []),
    exeName,
  );
}

// Used by the startup check to fail fast with a proper ENOENT if the executable doesn't exist.
// This is because on Windows, cross-spawn (used by execa) falls back to running the command through
// cmd.exe when it cannot resolve the executable path (e.g. custom FFmpeg directory pointing to a
// location without ffmpeg.exe), which instead fails with a confusing exit code 1:
// "'...' is not recognized as an internal or external command"
export async function checkFfExists(cmd: FfCommand) {
  await access(getFfPath(cmd)); // throws with code ENOENT if it doesn't exist
}

const getFfprobePath = () => getFfPath('ffprobe');
/** ⚠️ Do not use directly when running ffmpeg, because we need to add certain options before running, like `LD_LIBRARY_PATH` on linux */
export const getFfmpegPath = () => getFfPath('ffmpeg');

export function abortFfmpegs() {
  logger.info('Aborting', runningFfmpegs.size, 'ffmpeg process(es)');
  runningFfmpegs.forEach((process) => {
    process.abortController.abort();
  });
}

function handleProgress(
  process: { stderr: Readable | null },
  duration: number | undefined,
  onProgress: (a: number) => void,
  customMatcher?: (a: string) => void,
) {
  if (!onProgress || (process.stderr == null)) return;
  onProgress(0);

  const rl = readline.createInterface({ input: process.stderr });
  rl.on('line', (line) => {
    // console.log('progress', line);

    try {
      const progress = parseFfmpegProgressLine({ line, customMatcher, duration });
      if (progress != null) {
        onProgress(progress);
      }
    } catch (err) {
      logger.error('Failed to parse ffmpeg progress line:', err instanceof Error ? err.message : err);
    }
  });
}

function getExecaOptions<T extends ExecaOptions>({ env, cancelSignal, ...rest }: T) {
  // This is a ugly hack to please execa which expects cancelSignal to be a prototype of AbortSignal
  // however this gets lost during @electron/remote passing
  // https://github.com/sindresorhus/execa/blob/c8cff27a47b6e6f1cfbfec2bf7fa9dcd08cefed1/lib/terminate/cancel.js#L5
  if (cancelSignal != null) Object.setPrototypeOf(cancelSignal, new AbortController().signal);

  const execaOptions: Pick<ExecaOptions, 'env'> = {
    ...(cancelSignal != null && { cancelSignal }),
    ...rest,
    env: {
      ...env,
      // https://github.com/mifi/lossless-cut/issues/1143#issuecomment-1500883489
      ...(isLinux && !isDev && !customFfPath && { LD_LIBRARY_PATH: process.resourcesPath }),
    },
  };
  return execaOptions as T;
}

function getExecaBufferOptions(opts: ExecaOptions = {}) {
  const execaOptions: Pick<ExecaOptions, 'env'> & { encoding: 'buffer' } = {
    ...getExecaOptions(opts),
    ...opts,
    encoding: 'buffer' as const,
  };
  return execaOptions;
}

// todo collect warnings from ffmpeg output and show them after export? example: https://github.com/mifi/lossless-cut/issues/1469
function runFfmpegProcess(args: readonly string[], customExecaOptions?: ExecaOptions, additionalOptions?: { logCli?: boolean }) {
  const ffmpegPath = getFfmpegPath();
  const { logCli = true } = additionalOptions ?? {};
  if (logCli) logger.info(getFfCommandLine('ffmpeg', args));

  const abortController = new AbortController();
  const process = execa(ffmpegPath, args, getExecaBufferOptions({ ...customExecaOptions, cancelSignal: abortController.signal }));

  const wrapped = { process, abortController };

  (async () => {
    runningFfmpegs.add(wrapped);
    try {
      await process;
    } catch {
      // ignored here
    } finally {
      runningFfmpegs.delete(wrapped);
    }
  })();
  return process;
}

export async function runFfmpegConcat({ ffmpegArgs, concatTxt, totalDuration, onProgress }: {
  ffmpegArgs: string[],
  concatTxt: string,
  totalDuration: number,
  onProgress: (a: number) => void,
}) {
  const process = runFfmpegProcess(ffmpegArgs);

  handleProgress(process, totalDuration, onProgress);

  assert.ok(process.stdin != null);
  stringToStream(concatTxt).pipe(process.stdin);

  return process;
}

export async function runFfmpegWithProgress({ ffmpegArgs, duration, onProgress }: {
  ffmpegArgs: string[],
  duration?: number | undefined,
  onProgress: (a: number) => void,
}) {
  const process = runFfmpegProcess(ffmpegArgs);
  assert.ok(process.stderr != null);
  handleProgress(process, duration, onProgress);
  return process;
}

export async function runFfprobe(args: readonly string[], { timeout = isDev ? 10000 : 30000, logCli = true } = {}) {
  const ffprobePath = getFfprobePath();
  if (logCli) logger.info(getFfCommandLine('ffprobe', args));
  const ps = execa(ffprobePath, args, getExecaBufferOptions());
  const timer = setTimeout(() => {
    logger.warn('killing timed out ffprobe');
    ps.kill();
  }, timeout);
  try {
    return await ps;
  } finally {
    clearTimeout(timer);
  }
}

export interface Waveform {
  buffer: Buffer,
}

export async function renderWaveformPng({ filePath, start, duration, resample, color, streamIndex, timeout }: {
  filePath: string,
  start?: number,
  duration?: number,
  resample?: number,
  color: string,
  streamIndex: number,
  timeout?: number,
}): Promise<Waveform> {
  const args1 = [
    '-hide_banner',
    ...getInputArgs(filePath),
    '-vn',
    '-map', `0:${streamIndex}`,
    ...(start != null ? ['-ss', String(start)] : []),
    ...(duration != null ? ['-t', String(duration)] : []),
    ...(resample != null ? [
      // the operation is faster if we resample
      // the higher the resample rate, the faster the resample
      // but the slower the showwavespic operation will be...
      // https://github.com/mifi/lossless-cut/issues/260#issuecomment-605603456
      '-c:a', 'pcm_s32le',
      '-ar', String(resample),
    ] : [
      '-c', 'copy',
      // we seek after the input, so keep leading non-keyframe packets, or else the waveform is shifted
      // for audio files where not all packets are flagged as keyframes (see isCopyingOnlyAudioStreams in renderer)
      '-copyinkf',
    ]),
    '-f', 'matroska', // mpegts doesn't support vorbis etc
    '-',
  ];

  const args2 = [
    '-hide_banner',
    '-i', '-',
    '-filter_complex', `showwavespic=s=2000x300:scale=lin:filter=peak:split_channels=1:colors=${color}`,
    '-frames:v', '1',
    '-vcodec', 'png',
    '-f', 'image2',
    '-',
  ];

  logger.info(`${getFfCommandLine('ffmpeg', args1)} | \n${getFfCommandLine('ffmpeg', args2)}`);

  let ps1: ResultPromise<{ encoding: 'buffer' }> | undefined;
  let ps2: ResultPromise<{ encoding: 'buffer' }> | undefined;
  try {
    ps1 = runFfmpegProcess(args1, { buffer: false, ...(timeout != null && { timeout }) }, { logCli: false });
    ps2 = runFfmpegProcess(args2, timeout != null ? { timeout } : undefined, { logCli: false });
    assert.ok(ps1.stdout != null);
    assert.ok(ps2.stdin != null);
    ps1.stdout.pipe(ps2.stdin);

    const { stdout } = await ps2;

    return {
      buffer: Buffer.from(stdout),
    };
  } catch (err) {
    ps1?.kill();
    ps2?.kill();
    throw err;
  }
}

const getInputSeekArgs = ({ filePath, from, to }: { filePath: string, from?: number | undefined, to?: number | undefined }) => [
  ...(from != null ? ['-ss', formatFfmpegNumber(from)] : []),
  ...getInputArgs(filePath),
  ...(from != null && to != null ? ['-t', formatFfmpegNumber(to - from)] : []),
];

export function mapTimesToSegments(times: number[], includeLast: boolean) {
  const segments: { start: number, end: number | undefined }[] = [];
  for (let i = 0; i < times.length; i += 1) {
    const start = times[i];
    const end = times[i + 1];
    // end undefined is allowed for the last segment (means until end of video)
    if (start != null && (end != null || includeLast)) segments.push({ start, end });
  }
  return segments;
}

interface DetectedSegment {
  start: number,
  end: number,
}

// https://stackoverflow.com/questions/35675529/using-ffmpeg-how-to-do-a-scene-change-detection-with-timecode
export async function detectSceneChanges({ filePath, streamId, minChange, onProgress, onSegmentDetected, from, to, ffmpegHwaccel }: {
  filePath: string,
  streamId: number | undefined
  minChange: number | string,
  onProgress: (p: number) => void,
  onSegmentDetected: (p: DetectedSegment) => void,
  from: number,
  to: number,
  ffmpegHwaccel: FfmpegHwAccel,
}) {
  const args = [
    '-hide_banner',
    ...getHwaccelArgs(ffmpegHwaccel),
    ...getInputSeekArgs({ filePath, from, to }),
    '-map', streamId != null ? `0:${streamId}` : 'v:0',
    '-filter:v', `select='gt(scene,${minChange})',metadata=print:file=-:direct=1`, // direct=1 to flush stdout immediately
    '-f', 'null', '-',
  ];
  const process = runFfmpegProcess(args, { buffer: false });

  handleProgress(process, to - from, onProgress);

  assert.ok(process.stdout != null);
  const rl = readline.createInterface({ input: process.stdout });

  let lastTime: number | undefined;

  rl.on('line', (line) => {
    const match = /^frame:\d+\s+pts:\d+\s+pts_time:([\d.]+)/.exec(line);
    if (!match) return;
    const time = parseFloat(match[1]!);
    if (!Number.isNaN(time)) {
      if (lastTime != null && time > lastTime) {
        onSegmentDetected({ start: from + lastTime, end: from + time });
      }
      lastTime = time;
    }
  });

  await process;

  return { ffmpegArgs: args };
}

async function detectIntervals({ filePath, customArgs, onProgress, onSegmentDetected, from, to, matchLineTokens, boundingMode, ffmpegHwaccel }: {
  filePath: string,
  customArgs: string[],
  onProgress: (p: number) => void,
  onSegmentDetected: (p: DetectedSegment) => void,
  from: number,
  to: number,
  matchLineTokens: (line: string) => DetectedSegment | undefined,
  boundingMode: boolean,
  ffmpegHwaccel: FfmpegHwAccel,
}) {
  const args = [
    '-hide_banner',
    ...getHwaccelArgs(ffmpegHwaccel),
    ...getInputSeekArgs({ filePath, from, to }),
    ...customArgs,
    '-f', 'null', '-',
  ];
  const process = runFfmpegProcess(args, { buffer: false });

  let lastMidpoint: number | undefined;

  function customMatcher(line: string) {
    const match = matchLineTokens(line);
    if (match == null) return;
    const { start, end } = match;

    if (boundingMode) {
      onSegmentDetected({ start: from + start, end: from + end });
    } else {
      const midpoint = start + ((end - start) / 2);

      onSegmentDetected({ start: from + (lastMidpoint ?? 0), end: from + midpoint });
      lastMidpoint = midpoint;
    }
  }

  handleProgress(process, to - from, onProgress, customMatcher);

  await process;

  if (!boundingMode && lastMidpoint != null) {
    onSegmentDetected({
      start: from + lastMidpoint,
      end: to,
    });
  }

  return { ffmpegArgs: args };
}

const mapFilterOptions = (options: Record<string, string>) => Object.entries(options).map(([key, value]) => `${key}=${value}`).join(':');

export async function blackDetect({ streamId, filterOptions, ...rest }: {
  filePath: string,
  streamId: number | undefined,
  filterOptions: Record<string, string>,
  boundingMode: boolean,
  onProgress: (p: number) => void,
  onSegmentDetected: (p: DetectedSegment) => void,
  from: number,
  to: number,
  ffmpegHwaccel: FfmpegHwAccel,
}) {
  return detectIntervals({
    ...rest,
    matchLineTokens: parseBlackDetectLine,
    customArgs: [
      '-map', streamId != null ? `0:${streamId}` : 'v:0',
      '-filter:v', `blackdetect=${mapFilterOptions(filterOptions)}`,
    ],
  });
}

export async function silenceDetect({ streamId, filterOptions, ...rest }: {
  filePath: string,
  streamId: number | undefined,
  filterOptions: Record<string, string>,
  boundingMode: boolean,
  onProgress: (p: number) => void,
  onSegmentDetected: (p: DetectedSegment) => void,
  from: number,
  to: number,
  ffmpegHwaccel: FfmpegHwAccel,
}) {
  return detectIntervals({
    ...rest,
    matchLineTokens: parseSilenceDetectLine,
    customArgs: [
      '-map', streamId != null ? `0:${streamId}` : 'a:0',
      '-filter:a', `silencedetect=${mapFilterOptions(filterOptions)}`,
    ],
  });
}

/**
Finds a repeated loop between `from` and `to` (see `findLoop`).
`keepRanges` are the parts to keep, in play order (the whole range if there's no loop, or it's too long to search).
*/
export async function detectLoop({ filePath, streamId, fps, onProgress, from, to, ffmpegHwaccel }: {
  filePath: string,
  streamId: number | undefined,
  fps: number,
  onProgress?: ((p: number) => void) | undefined,
  from: number,
  to: number,
  ffmpegHwaccel: FfmpegHwAccel,
}) {
  if (to - from > maxLoopDetectDuration) return { ffmpegArgs: [], loopLength: undefined, keepRanges: [{ start: from, end: to }] };

  const args = [
    '-hide_banner',
    ...getHwaccelArgs(ffmpegHwaccel),
    ...getInputSeekArgs({ filePath, from, to }),
    '-map', streamId != null ? `0:${streamId}` : 'v:0',
    // fps filter, so that frame n is at n / fps also for variable frame rate video
    '-filter:v', `fps=${fps},scale=${loopThumbWidth}:${loopThumbHeight},format=gray`,
    '-f', 'rawvideo', '-',
  ];
  const process = runFfmpegProcess(args);
  if (onProgress) handleProgress(process, to - from, onProgress);
  const { stdout } = await process;

  const loop = findLoop(stdout, fps);
  if (loop == null) return { ffmpegArgs: args, loopLength: undefined, keepRanges: [{ start: from, end: to }] };
  return {
    ffmpegArgs: args,
    loopLength: loop.periodFrames / fps,
    keepRanges: loop.ranges.map(([start, end]) => ({ start: from + start / fps, end: from + end / fps })),
  };
}

/**
Reads what is needed to put a clip in a series (see `orderSeries`) and to leave out a repeated loop (see `findLoop`):
tiny greyscale thumbnails of the frames that are kept, at `fps`. Clips longer than `maxLoopDetectDuration` are not searched for a loop,
and only their first and last second are read.
*/
export async function analyzeClip({ filePath, streamId, fps, duration, ffmpegHwaccel }: {
  filePath: string,
  streamId: number,
  fps: number,
  duration: number,
  ffmpegHwaccel: FfmpegHwAccel,
}) {
  const thumbPixels = loopThumbWidth * loopThumbHeight;
  const readThumbs = async (from: number, to: number) => {
    const { stdout } = await runFfmpegProcess([
      '-hide_banner',
      ...getHwaccelArgs(ffmpegHwaccel),
      ...getInputSeekArgs({ filePath, from, to }),
      '-map', `0:${streamId}`,
      // fps filter, so that frame n is at n / fps also for variable frame rate video
      '-filter:v', `fps=${fps},scale=${loopThumbWidth}:${loopThumbHeight},format=gray`,
      '-f', 'rawvideo', '-',
    ]);
    return stdout;
  };

  if (duration > maxLoopDetectDuration) {
    const head = await readThumbs(0, Math.min(1, duration));
    const tail = await readThumbs(Math.max(0, duration - 1), duration);
    const ends = Buffer.concat([head, tail]);
    return { loopChecked: false, loopLength: undefined, keepRanges: undefined, repeatStart: undefined, thumbs: ends, frames: ends, framesAreEnds: true };
  }

  const frames = await readThumbs(0, duration);
  const loop = findLoop(frames, fps);
  if (loop == null) return { loopChecked: true, loopLength: undefined, keepRanges: undefined, repeatStart: undefined, thumbs: frames, frames, framesAreEnds: false };
  // the frames as they will be played: the kept ranges in order
  const thumbs = Buffer.concat(loop.ranges.map(([start, end]) => frames.subarray(start * thumbPixels, end * thumbPixels)));
  return {
    loopChecked: true,
    loopLength: loop.periodFrames / fps,
    keepRanges: loop.ranges.map(([start, end]) => ({ start: start / fps, end: end / fps })),
    // where the copies start: keeping everything before it keeps one pass and drops only the tail
    repeatStart: loop.repeatStartsFrame / fps,
    thumbs,
    frames,
    framesAreEnds: false,
  };
}

function getQualityOpts({ captureFormat, quality }: { captureFormat: CaptureFormat, quality: number }) {
  if (captureFormat === 'jpeg') return ['-q:v', String(getFfmpegJpegQuality(quality))];
  if (captureFormat === 'webp') return ['-q:v', String(Math.max(0, Math.min(100, Math.round(quality * 100))))];
  return [];
}

function getCodecOpts(captureFormat: CaptureFormat) {
  if (captureFormat === 'webp') return ['-c:v', 'libwebp']; // else we get only a single file for webp https://github.com/mifi/lossless-cut/issues/1693
  return [];
}

export async function captureFrames({ from, to, videoPath, outPathTemplate, quality, filter, framePts, onProgress, captureFormat }: {
  from: number,
  to?: number | undefined,
  videoPath: string,
  outPathTemplate: string,
  quality: number,
  filter?: string | undefined,
  framePts?: boolean | undefined,
  onProgress: (p: number) => void,
  captureFormat: CaptureFormat,
}) {
  const args = [
    '-ss', String(from),
    ...getInputArgs(videoPath),
    ...(to != null ? ['-t', String(Math.max(0, to - from))] : []),
    ...getQualityOpts({ captureFormat, quality }),
    // only apply filter for non-markers
    ...(to == null
      ? [
        '-frames:v', '1', // for markers, just capture 1 frame
      ] : (
        // for segments (non markers), apply filter (but only if there is one)
        filter != null ? [
          '-vf', filter,
          // https://superuser.com/questions/1336285/use-ffmpeg-for-thumbnail-selections
          ...(framePts ? ['-frame_pts', '1'] : []),
          '-fps_mode', 'passthrough', // else we get a ton of duplicates (thumbnail filter). `-vsync` was removed in ffmpeg 9
        ] : [])
    ),
    ...getCodecOpts(captureFormat),
    '-f', 'image2',
    '-y', outPathTemplate,
  ];

  const process = runFfmpegProcess(args, { buffer: false });

  if (to != null) {
    handleProgress(process, to - from, onProgress);
  }

  await process;

  onProgress(1);

  return args;
}

function getCaptureFrameArgs({ timestamp, videoPath, quality, captureFormat }: {
  timestamp: number,
  videoPath: string,
  quality: number,
  captureFormat: CaptureFormat,
}) {
  return [
    '-ss', String(timestamp),
    ...getInputArgs(videoPath),
    '-frames:v', '1',
    ...getQualityOpts({ captureFormat, quality }),
  ];
}

export async function captureFrameToClipboard({ timestamp, videoPath, quality }: {
  timestamp: number,
  videoPath: string,
  quality: number,
}) {
  const args = [
    ...getCaptureFrameArgs({ timestamp, videoPath, quality, captureFormat: 'jpeg' }),
    '-c:v', 'mjpeg',
    '-f', 'image2',
    '-',
  ];
  const { stdout } = await runFfmpegProcess(args);

  const png = nativeImage.createFromBuffer(Buffer.from(stdout)).toPNG();
  await clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]);
}

export async function captureFrameToFile({ timestamp, videoPath, outPath, quality, captureFormat }: {
  timestamp: number,
  videoPath: string,
  outPath: string,
  quality: number,
  captureFormat: CaptureFormat,
}) {
  const args = [
    ...getCaptureFrameArgs({ timestamp, videoPath, quality, captureFormat }),
    '-y', outPath,
  ];
  await runFfmpegProcess(args);
  return args;
}


const h264ProfileIdc: Record<string, number> = { Baseline: 66, 'Constrained Baseline': 66, Main: 77, Extended: 88, High: 100, 'High 10': 110, 'High 4:2:2': 122, 'High 4:4:4 Predictive': 244 };
const toHex = (n: number) => n.toString(16).padStart(2, '0');

/** The RFC 6381 codec string of a stream, for MediaSource.isTypeSupported, or undefined if it isn't one that Chromium's MediaSource plays */
function getMseCodec({ codec_name: codecName, profile, level }: { codec_name?: string, profile?: string, level?: number }) {
  if (codecName === 'h264') return `avc1.${toHex(h264ProfileIdc[profile ?? ''] ?? 100)}00${toHex(level ?? 40)}`;
  if (codecName === 'hevc') return `hvc1.${profile === 'Main 10' ? 2 : 1}.6.L${level ?? 93}.B0`;
  if (codecName === 'vp9') return 'vp09.00.40.08';
  if (codecName === 'av1') return 'av01.0.08M.08';
  if (codecName === 'aac') return profile === 'HE-AAC' ? 'mp4a.40.5' : 'mp4a.40.2';
  if (codecName === 'opus') return 'opus';
  if (codecName === 'flac') return 'flac';
  if (codecName === 'mp3') return 'mp4a.6B';
  return undefined;
}

/**
One track of a file as a fragmented MP4 (stream copy) for MediaSource, for playing a list of files back to back at full quality
(see sequencePlayer). `outpoint`: stop there (a file cut short without re-encoding). Audio that MediaSource can't play (e.g. PCM)
is encoded to AAC, for the preview only. `firstPts`: the time of the first frame in the stream (e.g. the B-frame delay).
*/
export async function readSequencePartStream({ path, track, outpoint }: { path: string, track: 'video' | 'audio', outpoint?: number | undefined }) {
  const select = track === 'video' ? 'v:0' : 'a:0';
  const { stdout: probeOut } = await runFfprobe(['-v', 'error', ...getInputArgs(path), '-select_streams', select, '-show_entries', 'stream=codec_name,profile,level:packet=pts_time,dts_time', '-read_intervals', '%+#8', '-of', 'json'], { logCli: false });
  const probed: { streams?: { codec_name?: string, profile?: string, level?: number }[], packets?: { pts_time?: string, dts_time?: string }[] } = JSON.parse(new TextDecoder().decode(probeOut));
  const [stream] = probed.streams ?? [];
  if (stream == null) return undefined;
  const reencodeAudio = track === 'audio' && getMseCodec(stream) == null;
  const codec = reencodeAudio ? 'mp4a.40.2' : getMseCodec(stream);
  if (codec == null) return undefined;
  const times = (key: 'pts_time' | 'dts_time') => (probed.packets ?? []).map((p) => Number(p[key])).filter((t) => Number.isFinite(t));
  // the remuxed stream starts decoding at 0, so its first frame is shown this much later
  const firstPts = reencodeAudio ? 0 : Math.max(0, Math.min(...times('pts_time')) - Math.min(...times('dts_time')));

  const { stdout } = await runFfmpegProcess([
    '-hide_banner', '-loglevel', 'error',
    ...getInputArgs(path),
    ...(outpoint != null ? ['-t', formatFfmpegNumber(outpoint)] : []),
    '-map', `0:${select}`,
    ...(reencodeAudio ? ['-c:a', 'aac', '-b:a', '160k'] : ['-c', 'copy']),
    '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
    '-f', 'mp4', '-',
  ], undefined, { logCli: false });
  return { data: stdout, firstPts: Number.isFinite(firstPts) ? firstPts : 0, mime: `${track}/mp4; codecs="${codec}"` };
}

async function readFormatData(filePath: string): Promise<FFprobeFormat> {
  logger.info('readFormatData', filePath);

  const { stdout } = await runFfprobe([
    '-of', 'json', '-show_format', ...getInputArgs(filePath), '-hide_banner',
  ]);
  return JSON.parse(new TextDecoder().decode(stdout)).format;
}

export async function getDuration(filePath: string) {
  return parseFfprobeDuration((await readFormatData(filePath)).duration);
}

const enableLog = false;
const encode = true;

export function createMediaSourceProcess({ path, videoStreamIndex, audioStreams, seekTo, size, fps, rotate, forceColorspace, ffmpegHwaccel }: {
  path: string,
  videoStreamIndex?: number | undefined,
  audioStreams: AudioStreamInfo[],
  seekTo: number,
  size?: number | undefined,
  fps?: number | undefined,
  rotate: number | undefined,
  forceColorspace?: boolean | undefined,
  ffmpegHwaccel: FfmpegHwAccel,
}) {
  function getFilters() {
    const graph: string[] = [];

    if (videoStreamIndex != null) {
      const videoFilters: string[] = [];

      // we need to reduce the color space to bt709 for compatibility with most OS'es and hardware combinations
      // especially because of this bug https://github.com/electron/electron/issues/47947
      // see also https://www.reddit.com/r/ffmpeg/comments/jlk2zn/how_to_encode_using_bt709/

      const getScaleFilter = () => {
        const scaleFilterOptions: string[] = [];

        if (size != null) scaleFilterOptions.push(`${size}:${size}:flags=lanczos:force_original_aspect_ratio=decrease:force_divisible_by=2`);
        scaleFilterOptions.push('in_color_matrix=auto:in_range=auto:out_color_matrix=bt709:out_range=tv');

        if (scaleFilterOptions.length === 0) return [];
        return [
          // scale down first to reduce processing load
          `scale=${scaleFilterOptions.join(':')}`,
          'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709',
          // 'setparams=auto:tv:bt709:bt709:bt709:auto',
        ];
      };

      videoFilters.push(
        // Not sure but I think fps filter should be first to discard unneeded frames early (for performance)
        ...(fps != null ? [`fps=${fps}`] : []),

        // When dealing with certain PRORES 10 bit files, possibly due to invaid color space info (example fixture clipcanvas_14348_PRORES_HQ-every-frame-keyframe.mov)
        // we need to ensure a correct colorspace first, or else the scale filter could fail with e.g.:
        // [swscaler @ 0x999fb8000] Unsupported input (Operation not supported): fmt:yuv422p10le csp:bt709 prim:reserved trc:reserved -> fmt:yuv420p csp:bt709 prim:reserved trc:reserved
        // https://www.reddit.com/r/ffmpeg/comments/1noakxm/swscaler_says_unsupported_input/
        // https://www.reddit.com/r/ffmpeg/comments/1pfme4p/swscaler_unsupported_input_again/
        // https://www.reddit.com/r/ffmpeg/comments/1j7k3vg/colorspace_issues_when_extracting_frames/
        ...(forceColorspace ? ['colorspace=iall=bt709:all=bt709'] : []),

        // After much testing, swscaler (scale filter) seems to be the fastest way to convert color spaces
        ...getScaleFilter(),

        // We could also have used zscale, but it needs ffmpeg built with zimg library and `--enable-libzimg`, *and* it seems slower than swscaler:
        // 'zscale=matrix=bt709:primaries=bt709:transfer=bt709,format=yuv420p',
        // scaling down first makes it slightly faster but it's still slower than swscaler:
        // `zscale=w=min((iw/ih)*${size}\\,${size}):h=-2:matrix=bt709:primaries=bt709:transfer=bt709,format=yuv420p`,
        // and zscale *also* fails if input color parameters are invalid:
        // zscale code 3074: no path between colorspaces
        // https://www.reddit.com/r/ffmpeg/comments/1j97o3q/yet_another_no_path_between_colorspaces_problem/
        // this filter even if input color parameters are invalid, but it forces input to be interpreted as bt709:
        // 'zscale=matrixin=bt709:primariesin=bt709:transferin=bt709:matrix=bt709:primaries=bt709:transfer=bt709',
        // we could also have used `tonemap=hable` but it's also slow:
        // 'tonemap=hable',
        // https://gist.github.com/goyuix/033d35846b05733d77f568b754e7c3ea
        // https://superuser.com/questions/1732301/convert-10bit-hdr-video-to-8bit-frames/1732684#1732684

        // finally, convert to most compatible pixel format:
        'format=yuv420p',
      );

      const videoFiltersStr = videoFilters.length > 0 ? videoFilters.join(',') : 'null';
      graph.push(`[0:${videoStreamIndex}]${videoFiltersStr}[video]`);
    }

    if (audioStreams.length > 0) {
      // some streams have a channel layout that ffmpeg cannot resample or downmix, so relabel it first
      const getAudioFilters = (stream: AudioStreamInfo, rest: string[]) => {
        const filters = [getFixChannelLayoutFilter(stream), ...rest].filter((filter) => filter != null);
        return filters.length > 0 ? filters.join(',') : 'anull';
      };

      if (audioStreams.length > 1) {
        const resampledStr = audioStreams.map(({ index }) => `[resampled${index}]`).join('');
        const weightsStr = audioStreams.map(() => '1').join(' ');
        graph.push(
          // First resample because else we get the lowest sample rate
          ...audioStreams.map((stream) => `[0:${stream.index}]${getAudioFilters(stream, ['aresample=44100'])}[resampled${stream.index}]`),
          // now mix all audio channels together
          `${resampledStr}amix=inputs=${audioStreams.length}:duration=longest:weights=${weightsStr}:normalize=0:dropout_transition=2[audio]`,
        );
      } else {
        graph.push(`[0:${audioStreams[0]!.index}]${getAudioFilters(audioStreams[0]!, [])}[audio]`);
      }
    }

    if (graph.length === 0) return [];
    return ['-filter_complex', graph.join(';')];
  }

  const videoEncodeArgs = [
    'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-crf', '10',
  ];

  // const videoEncodeArgs = ['h264_videotoolbox', '-b:v', '5M']


  const args = [
    '-hide_banner',
    ...(enableLog ? [] : ['-loglevel', 'error']),
    ...getHwaccelArgs(ffmpegHwaccel),

    // https://stackoverflow.com/questions/16658873/how-to-minimize-the-delay-in-a-live-streaming-with-ffmpeg
    // https://unix.stackexchange.com/questions/25372/turn-off-buffering-in-pipe
    // https://stackoverflow.com/questions/30868854/flush-latency-issue-with-fragmented-mp4-creation-in-ffmpeg
    '-fflags', '+nobuffer+flush_packets+discardcorrupt',
    '-avioflags', 'direct',
    // '-flags', 'low_delay', // this seems to ironically give a *higher* delay
    '-flush_packets', '1',

    '-ss', String(seekTo),

    ...(rotate != null ? [
      '-display_rotation', '0',
      '-noautorotate',
    ] : []),

    ...getInputArgs(path),

    '-fps_mode', 'passthrough',

    '-map_metadata', '-1',
    '-map_chapters', '-1',

    ...(encode ? [
      ...getFilters(),

      ...(videoStreamIndex != null ? [
        '-map', '[video]',
        '-c:v', ...videoEncodeArgs,

        '-g', '1', // reduces latency and buffering
      ] : ['-vn']),

      ...(audioStreams.length > 0 ? [
        '-map', '[audio]',
        '-ac', '2', '-c:a', 'aac', '-b:a', '128k',
      ] : ['-an']),

      // May alternatively use webm/vp8 https://stackoverflow.com/questions/24152810/encoding-ffmpeg-to-mpeg-dash-or-webm-with-keyframe-clusters-for-mediasource
    ] : [
      '-c', 'copy',
    ]),

    '-f', 'mp4', '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-',
  ];

  logger.info(getFfCommandLine('ffmpeg', args));

  return execa(getFfmpegPath(), args, getExecaOptions({ buffer: { stdout: false, stderr: true }, encoding: 'utf8' }));
}

export async function downloadMediaUrl(url: string, outPath: string) {
  throwIfDisabledNetworking();

  // User agent taken from https://techblog.willshouse.com/2012/01/03/most-common-user-agents/
  const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-user_agent', userAgent,
    '-i', url,
    '-c', 'copy',
    outPath,
  ];

  await runFfmpegProcess(args);
}

// Don't pass complex objects (execa decorated promise) over the bridge (the process). Instead convert it to a normal promise
export const runFfmpeg = async (...args: Parameters<typeof runFfmpegProcess>) => runFfmpegProcess(...args);
