import { test, expect, describe } from 'vitest';

import type { ConcatInput } from './concat';
import { getConcatInput, getConcatProblems, getConcatReencodeInputArgs, getConcatReencodeOutputArgs, getConcatReencodeTarget, getConcatSegment, getStreamRotation } from './concat';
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
