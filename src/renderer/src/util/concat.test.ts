import { test, expect, describe } from 'vitest';

import type { ConcatInput } from './concat';
import { getConcatInput, getConcatProblems, getConcatReencodeInputArgs, getConcatReencodeOutputArgs, getConcatReencodePlan, getConcatReencodeTarget, getConcatReferenceIndex, getConcatSegment, getLosslessEndTrim, getListReferenceIndex, getStreamRotation, hasHiddenFrames } from './concat';
import type { FFprobeStream } from '../../../common/ffprobe';


const videoStream = { index: 0, codec_type: 'video', codec_name: 'h264', width: 1280, height: 720, pix_fmt: 'yuv420p', level: 31, profile: 'High', r_frame_rate: '30/1', time_base: '1/15360' } as FFprobeStream;
const audioStream = { index: 1, codec_type: 'audio', codec_name: 'aac', sample_fmt: 'fltp', profile: 'LC', r_frame_rate: '0/0', time_base: '1/48000' } as FFprobeStream;

const file = (path: string, streams: FFprobeStream[]) => [path, { ffprobeMeta: { streams } }] as const;

describe('getConcatProblems', () => {
  test('no files', () => {
    expect(getConcatProblems([])).toStrictEqual({});
  });

  test('matching files', () => {
    expect(getConcatProblems([
      file('a', [videoStream, audioStream]),
      file('b', [videoStream, audioStream]),
      file('c', [{ ...videoStream }, { ...audioStream }]),
    ])).toStrictEqual({});
  });

  test('parameter mismatch', () => {
    expect(getConcatProblems([
      file('a', [videoStream, audioStream]),
      file('b', [{ ...videoStream, width: 1920, height: 1080 }, audioStream]),
      file('c', [videoStream, { ...audioStream, codec_name: 'mp3' }]),
    ])).toStrictEqual({
      b: [
        { type: 'parameter_mismatch', index: 0, key: 'width', values: [1280, 1920] },
        { type: 'parameter_mismatch', index: 0, key: 'height', values: [720, 1080] },
      ],
      c: [
        { type: 'parameter_mismatch', index: 1, key: 'codec_name', values: ['aac', 'mp3'] },
      ],
    });
  });

  test('avg_frame_rate is ignored', () => {
    expect(getConcatProblems([
      file('a', [{ ...videoStream, avg_frame_rate: '30/1' }]),
      file('b', [{ ...videoStream, avg_frame_rate: '2997/100' }]),
    ])).toStrictEqual({});
  });

  test('extraneous stream', () => {
    expect(getConcatProblems([
      file('a', [videoStream]),
      file('b', [videoStream, audioStream]),
    ])).toStrictEqual({
      b: [{ type: 'extraneous', index: 1 }],
    });
  });

  test('missing stream', () => {
    expect(getConcatProblems([
      file('a', [videoStream, audioStream]),
      file('b', [videoStream]),
    ])).toStrictEqual({
      b: [{ type: 'missing', index: 1 }],
    });
  });

  test('rotation mismatch', () => {
    const rotated = (rotation: number) => ({ ...videoStream, side_data_list: [{ side_data_type: 'Display Matrix', rotation }] });
    expect(getConcatProblems([
      file('a', [videoStream]),
      file('b', [rotated(90)]),
      file('c', [rotated(0)]),
      file('d', [rotated(-180)]),
    ])).toStrictEqual({
      b: [{ type: 'parameter_mismatch', index: 0, key: 'rotation', values: [0, 90] }],
      d: [{ type: 'parameter_mismatch', index: 0, key: 'rotation', values: [0, 180] }],
    });
  });

  test('sample aspect ratio mismatch (unknown counts as square)', () => {
    expect(getConcatProblems([
      file('a', [videoStream]),
      file('b', [{ ...videoStream, sample_aspect_ratio: '1:1' }]),
      file('c', [{ ...videoStream, sample_aspect_ratio: '4:3' }]),
      file('d', [{ ...videoStream, sample_aspect_ratio: '0:1' }]),
    ])).toStrictEqual({
      c: [{ type: 'parameter_mismatch', index: 0, key: 'sample_aspect_ratio', values: ['1:1', '4:3'] }],
    });
  });

  test('sample aspect ratio is part of the format', () => {
    // two anamorphic clips and one square-pixel clip: the anamorphic ones are the reference
    expect(getListReferenceIndex([
      ['a', { ffprobeMeta: { streams: [videoStream], format: {} } }] as const,
      ['b', { ffprobeMeta: { streams: [{ ...videoStream, sample_aspect_ratio: '4:3' }], format: {} } }] as const,
      ['c', { ffprobeMeta: { streams: [{ ...videoStream, sample_aspect_ratio: '4:3' }], format: {} } }] as const,
    ])).toBe(1);
  });
});

test('getStreamRotation', () => {
  expect(getStreamRotation({})).toBe(0);
  expect(getStreamRotation({ side_data_list: [{ side_data_type: 'Display Matrix', rotation: -90 }] })).toBe(270);
  expect(getStreamRotation({ side_data_list: [{ side_data_type: 'Other' }, { side_data_type: 'Display Matrix', rotation: 180 }] })).toBe(180);
});

describe('re-encode', () => {
  const firstInput: ConcatInput = { kind: 'media', path: '/a.mp4', duration: 2.01, video: { width: 1280, height: 720, sampleAspectRatio: '1:1', rotation: 0, frameRate: '30/1', pixFmt: 'yuv420p' }, audio: { sampleRate: 48000, channelLayout: 'stereo', channels: 2, codec: 'aac', bitrate: 128000 } };
  const target = getConcatReencodeTarget({ inputs: [firstInput], videoEncoder: { codec: 'h264', bitrate: 3000000 } });

  test('getConcatInput', () => {
    expect(getConcatInput({
      path: '/b.mov',
      ffprobeMeta: {
        format: { duration: '2.500000' },
        streams: [
          { ...videoStream, index: 0, disposition: { attached_pic: 1 } } as FFprobeStream, // thumbnail is ignored
          { ...videoStream, index: 1, width: 720, height: 480, sample_aspect_ratio: '32:27', r_frame_rate: '90000/1', avg_frame_rate: '30000/1001', side_data_list: [{ side_data_type: 'Display Matrix', rotation: -90 }] },
          { ...audioStream, index: 2, sample_rate: '44100', channels: 1, channel_layout: 'mono', bit_rate: '96000' },
          { ...audioStream, index: 3, codec_name: 'ac3' },
        ],
      },
    })).toStrictEqual({
      kind: 'media',
      path: '/b.mov',
      duration: 2.5,
      video: { width: 720, height: 480, sampleAspectRatio: '32:27', rotation: 270, frameRate: '30000/1001', pixFmt: 'yuv420p' },
      audio: { sampleRate: 44100, channelLayout: 'mono', channels: 1, codec: 'aac', bitrate: 96000 },
    });

    expect(getConcatInput({ path: '/c.mp3', ffprobeMeta: { format: {}, streams: [{ ...audioStream, index: 0 }] } })).toStrictEqual({
      kind: 'media', path: '/c.mp3', duration: 0, audio: { sampleRate: undefined, channelLayout: undefined, channels: undefined, codec: 'aac', bitrate: undefined },
    });
  });

  test('getConcatReencodeTarget', () => {
    expect(target).toStrictEqual({
      video: { width: 1280, height: 720, frameRate: '30/1', pixFmt: 'yuv420p', codec: 'h264', bitrate: 3000000 },
      audio: { sampleRate: 48000, channelLayout: 'stereo', codec: 'aac', bitrate: 128000 },
    });

    // display size of the first video (sample aspect ratio, rotation), audio from the first file that has audio
    expect(getConcatReencodeTarget({
      inputs: [
        { kind: 'media', path: '/a', duration: 1, video: { width: 720, height: 480, sampleAspectRatio: '32:27', rotation: 90 } },
        { kind: 'media', path: '/b', duration: 1, audio: { channels: 1, codec: 'mp3' } },
      ],
      videoEncoder: { codec: 'libx264' },
    })).toStrictEqual({
      video: { width: 480, height: 854, frameRate: '30', pixFmt: 'yuv420p', codec: 'libx264' },
      audio: { sampleRate: 48000, channelLayout: 'mono', codec: 'mp3', bitrate: undefined },
    });

    // audio only
    expect(getConcatReencodeTarget({ inputs: [{ kind: 'media', path: '/a', duration: 1, audio: { codec: 'flac' } }], videoEncoder: undefined }))
      .toStrictEqual({ video: undefined, audio: { sampleRate: 48000, channelLayout: 'stereo', codec: 'flac', bitrate: undefined } });
  });

  test('getConcatSegment', () => {
    expect(getConcatSegment({ input: firstInput, target })).toStrictEqual({ duration: 2, numFrames: 60 });
    expect(getConcatSegment({ input: { ...firstInput, trim: { start: 1, end: 1.52 } }, target })).toStrictEqual({ duration: 0.5333333333333333, numFrames: 16 });
    expect(getConcatSegment({ input: firstInput, target: { audio: target.audio } })).toStrictEqual({ duration: 2.01, numFrames: undefined });
  });

  test('getConcatReencodeInputArgs', () => {
    expect(getConcatReencodeInputArgs({ input: firstInput, target, outPath: '/tmp/0.mkv' })).toStrictEqual([
      '-hide_banner',
      '-i', '/a.mp4',
      '-filter_complex', '[0:v:0]scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30/1:start_time=0,format=yuv420p,tpad=stop_mode=clone:stop_duration=2.000000,trim=end_frame=60[v];[0:a:0]aresample=48000:async=1:first_pts=0,aformat=channel_layouts=stereo,apad,atrim=end_sample=96000[a]',
      '-map', '[v]', '-c:v', 'h264', '-b:v', '3000000',
      '-map', '[a]', '-c:a', 'pcm_s24le',
      '-f', 'matroska', '-y', '/tmp/0.mkv',
    ]);
  });

  test('getConcatReencodeInputArgs with missing audio, anamorphic video and trim', () => {
    expect(getConcatReencodeInputArgs({
      input: { kind: 'media', path: '/b.mp4', duration: 10, trim: { start: 1, end: 2 }, video: { width: 720, height: 480, sampleAspectRatio: '32:27', rotation: 0, frameRate: '25/1', pixFmt: 'yuv422p' } },
      target,
      outPath: '/tmp/1.mkv',
    })).toStrictEqual([
      '-hide_banner',
      '-ss', '1.000000', '-t', '1.000000',
      '-i', '/b.mp4',
      '-filter_complex', '[0:v:0]scale=w=\'iw*sar\':h=ih,scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30/1:start_time=0,format=yuv420p,tpad=stop_mode=clone:stop_duration=1.000000,trim=end_frame=30[v];anullsrc=r=48000:cl=stereo,atrim=end_sample=48000[a]',
      '-map', '[v]', '-c:v', 'h264', '-b:v', '3000000',
      '-map', '[a]', '-c:a', 'pcm_s24le',
      '-f', 'matroska', '-y', '/tmp/1.mkv',
    ]);
  });

  test('getConcatReencodeInputArgs with missing video', () => {
    const args = getConcatReencodeInputArgs({ input: { kind: 'media', path: '/c.mp3', duration: 1, audio: { codec: 'mp3' } }, target, outPath: '/tmp/2.mkv' });
    expect(args[args.indexOf('-filter_complex') + 1]).toBe('color=c=black:s=1280x720:r=30/1,format=yuv420p,trim=end_frame=30[v];[0:a:0]aresample=48000:async=1:first_pts=0,aformat=channel_layouts=stereo,apad,atrim=end_sample=48000[a]');
  });

  test('getConcatReencodeOutputArgs', () => {
    expect(getConcatReencodeOutputArgs(target)).toStrictEqual(['-map', '0:v:0', '-c:v', 'copy', '-map', '0:a:0', '-c:a', 'aac', '-b:a', '128000']);
    expect(getConcatReencodeOutputArgs({ audio: { sampleRate: 44100, channelLayout: 'stereo', codec: 'flac' } })).toStrictEqual(['-map', '0:a:0', '-c:a', 'flac']);
  });
});

describe('reference and hidden frames', () => {
  const withDuration = (path: string, streams: FFprobeStream[], duration: string) => [path, { ffprobeMeta: { streams, format: { duration } } }] as const;
  const odd = { ...videoStream, width: 1920, height: 1080 };

  test('getConcatReferenceIndex picks the format with the largest total duration', () => {
    expect(getConcatReferenceIndex([])).toBe(0);
    expect(getConcatReferenceIndex([withDuration('a', [odd, audioStream], '3'), withDuration('b', [videoStream, audioStream], '2'), withDuration('c', [videoStream, audioStream], '2')])).toBe(1);
    // one long file outweighs several short ones
    expect(getConcatReferenceIndex([withDuration('a', [odd], '60'), withDuration('b', [videoStream], '2'), withDuration('c', [videoStream], '2')])).toBe(0);
    // tie: the earliest file
    expect(getConcatReferenceIndex([withDuration('a', [odd], '2'), withDuration('b', [videoStream], '2')])).toBe(0);
  });

  test('getListReferenceIndex: the format most clips share, else the first clip', () => {
    expect(getListReferenceIndex([])).toBe(0);
    // a long odd clip doesn't decide the format when two others share one
    expect(getListReferenceIndex([withDuration('a', [odd], '60'), withDuration('b', [videoStream], '2'), withDuration('c', [videoStream], '2')])).toBe(1);
    // all different: the first clip, not the longest
    expect(getListReferenceIndex([withDuration('a', [videoStream], '2'), withDuration('b', [odd], '60')])).toBe(0);
    // equally shared: the one with more footage
    expect(getListReferenceIndex([withDuration('a', [odd], '2'), withDuration('b', [odd], '2'), withDuration('c', [videoStream], '5'), withDuration('d', [videoStream], '5')])).toBe(2);
  });

  test('getConcatProblems with a reference other than the first file', () => {
    expect(getConcatProblems([file('a', [odd]), file('b', [videoStream]), file('c', [videoStream])], 1)).toStrictEqual({
      a: [
        { type: 'parameter_mismatch', index: 0, key: 'width', values: [1280, 1920] },
        { type: 'parameter_mismatch', index: 0, key: 'height', values: [720, 1080] },
      ],
    });
  });

  test('hasHiddenFrames', () => {
    const v = { ...videoStream, r_frame_rate: '30/1' };
    expect(hasHiddenFrames({ ...v, nb_frames: '60', duration: '2.000000' })).toBe(false);
    // cut with stream copy 9 frames after a keyframe: the edit list hides them
    expect(hasHiddenFrames({ ...v, nb_frames: '71', duration: '2.066667' })).toBe(true);
    expect(hasHiddenFrames({ ...audioStream, nb_frames: '200', duration: '2.0' })).toBe(false);
    expect(getConcatProblems([file('a', [{ ...v, nb_frames: '71', duration: '2.066667' }]), file('b', [v])], 1)).toStrictEqual({
      a: [{ type: 'hidden_frames', index: 0 }],
    });
  });
});

describe('getConcatReencodePlan', () => {
  const h264 = { ...videoStream, index: 0, profile: 'High', level: 31, has_b_frames: 2, time_base: '1/15360', sample_aspect_ratio: '1:1' } as FFprobeStream;
  const aac = { ...audioStream, index: 1 };
  const files = [file('a', [h264, aac]), file('b', [{ ...h264, width: 640 }, aac]), file('c', [h264, aac])];
  const problems = getConcatProblems(files, 0);
  const plan = (overrides: Partial<Parameters<typeof getConcatReencodePlan>[0]> = {}) => getConcatReencodePlan({ files, problems, referenceIndex: 0, outFormat: 'mp4', lossyMode: false, ...overrides });

  test('only the files that don\'t match are re-encoded', () => {
    expect(plan()).toStrictEqual({
      referenceIndex: 0,
      reencodeAll: false,
      reencodePaths: ['b'],
      loopReencodePaths: [],
      endTrims: {},
      matchReference: { videoArgs: ['-profile:v', 'high', '-level:v', '31', '-x264-params', 'sps-id=1'], timescale: 15360 },
    });
    // no B-frames in the copied files: none in the re-encoded ones either
    expect(getConcatReencodePlan({ files: [file('a', [{ ...h264, has_b_frames: 0, profile: 'Constrained Baseline' }])], problems: {}, referenceIndex: 0, outFormat: 'mov', lossyMode: false })).toMatchObject({
      reencodeAll: false, matchReference: { videoArgs: ['-profile:v', 'baseline', '-level:v', '31', '-bf', '0', '-x264-params', 'sps-id=1'] },
    });
  });

  test('files with a repeated loop: an end cut without B-frames is copied, others are re-encoded', () => {
    const noB = { ...h264, has_b_frames: 0, avg_frame_rate: '30/1' } as FFprobeStream;
    const loopFiles = [file('a', [noB, aac]), file('tail', [noB, aac]), file('midloop', [noB, aac]), file('bframes', [{ ...noB, has_b_frames: 2 }, aac]), file('odd', [{ ...noB, width: 640 }, aac])];
    const keepRangesByPath = { tail: [{ start: 0, end: 2.1 }], midloop: [{ start: 2, end: 3 }, { start: 0, end: 2 }], bframes: [{ start: 0, end: 2 }], odd: [{ start: 0, end: 2 }] };
    expect(getConcatReencodePlan({ files: loopFiles, problems: getConcatProblems(loopFiles, 0), referenceIndex: 0, outFormat: 'mp4', lossyMode: false, keepRangesByPath })).toMatchObject({
      reencodeAll: false,
      // odd doesn't match: re-encoded anyway (with its kept range)
      reencodePaths: ['midloop', 'bframes', 'odd'],
      loopReencodePaths: ['midloop', 'bframes'],
      endTrims: { tail: 2.1 - 0.000001 },
    });
  });

  test('getLosslessEndTrim', () => {
    const noB = { ...h264, has_b_frames: 0, avg_frame_rate: '30/1' } as FFprobeStream;
    expect(getLosslessEndTrim([noB, aac], [{ start: 0, end: 3 }])).toBe(3 - 0.000001);
    expect(getLosslessEndTrim([noB, aac], [{ start: 1, end: 3 }])).toBeUndefined();
    expect(getLosslessEndTrim([noB, aac], [{ start: 0, end: 1 }, { start: 2, end: 3 }])).toBeUndefined();
    expect(getLosslessEndTrim([{ ...noB, has_b_frames: 2 }, aac], [{ start: 0, end: 3 }])).toBeUndefined();
    // variable frame rate
    expect(getLosslessEndTrim([{ ...noB, avg_frame_rate: '2997/100' }, aac], [{ start: 0, end: 3 }])).toBeUndefined();
    expect(getLosslessEndTrim([{ ...noB, r_frame_rate: '120/1', avg_frame_rate: '120/1' }, aac], [{ start: 0, end: 3 }])).toBeUndefined();
    expect(getLosslessEndTrim([aac], [{ start: 0, end: 3 }])).toBeUndefined();
  });

  test('falls back to re-encoding all files', () => {
    expect(plan({ outFormat: 'matroska' })).toStrictEqual({ referenceIndex: 0, reencodeAll: true, reason: 'outFormat' });
    expect(plan({ lossyMode: true })).toMatchObject({ reencodeAll: true, reason: 'lossyMode' });
    expect(plan({ files: [file('a', [{ ...h264, codec_name: 'hevc' }, aac])] })).toMatchObject({ reencodeAll: true, reason: 'notH264' });
    expect(plan({ files: [file('a', [{ ...h264, side_data_list: [{ side_data_type: 'Display Matrix', rotation: 90 }] }, aac])] })).toMatchObject({ reencodeAll: true, reason: 'rotation' });
    expect(plan({ files: [file('a', [{ ...h264, sample_aspect_ratio: '32:27' }, aac])] })).toMatchObject({ reencodeAll: true, reason: 'rotation' });
    expect(plan({ files: [file('a', [h264, { ...aac, codec_name: 'mp3' }])] })).toMatchObject({ reencodeAll: true, reason: 'audioCodec' });
    expect(plan({ files: [file('a', [{ ...aac, index: 0 }, { ...h264, index: 1 }])] })).toMatchObject({ reencodeAll: true, reason: 'streamLayout' });
  });

  test('getConcatReencodeInputArgs matching the reference', () => {
    const input: ConcatInput = { kind: 'media', path: '/b.mp4', duration: 2, video: { width: 640, height: 720, rotation: 0, frameRate: '30/1', pixFmt: 'yuv420p' }, audio: { sampleRate: 44100, channels: 1, codec: 'aac' } };
    const target = getConcatReencodeTarget({ inputs: [getConcatInput({ path: '/a.mp4', ffprobeMeta: { format: { duration: '2' }, streams: [h264, { ...aac, sample_rate: '48000', channel_layout: 'stereo', bit_rate: '128000' }] } })], videoEncoder: { codec: 'libx264', bitrate: 2000000 } });
    const args = getConcatReencodeInputArgs({ input, target, outPath: '/tmp/1.mp4', matchReference: { videoArgs: ['-profile:v', 'high', '-x264-params', 'sps-id=1'], timescale: 15360 } });
    expect(args.slice(args.indexOf('-map'))).toStrictEqual([
      '-map', '[v]', '-c:v', 'libx264', '-b:v', '2000000', '-profile:v', 'high', '-x264-params', 'sps-id=1',
      '-map', '[a]', '-c:a', 'aac', '-b:a', '128000',
      '-video_track_timescale', '15360', '-f', 'mp4', '-y', '/tmp/1.mp4',
    ]);
  });

  test('getConcatReencodeOutputArgs options', () => {
    const target = { video: { width: 2, height: 2, frameRate: '30', pixFmt: 'yuv420p', codec: 'hevc' }, audio: { sampleRate: 48000, channelLayout: 'stereo', codec: 'aac' } };
    expect(getConcatReencodeOutputArgs(target, { resyncAudio: true, outFormat: 'mp4' })).toStrictEqual(['-map', '0:v:0', '-c:v', 'copy', '-tag:v', 'hvc1', '-map', '0:a:0', '-af', 'aresample=async=1:min_hard_comp=0.001:first_pts=0', '-c:a', 'aac']);
    expect(getConcatReencodeOutputArgs(target, { outFormat: 'matroska' })).toStrictEqual(['-map', '0:v:0', '-c:v', 'copy', '-map', '0:a:0', '-c:a', 'aac']);
  });
});
