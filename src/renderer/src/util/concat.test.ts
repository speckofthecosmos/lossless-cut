import { test, expect, describe } from 'vitest';

import { getConcatProblems } from './concat';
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
        { type: 'parameter_mismatch', index: 0, key: 'width', values: ['1920', 1280] },
        { type: 'parameter_mismatch', index: 0, key: 'height', values: ['1080', 720] },
      ],
      c: [
        { type: 'parameter_mismatch', index: 1, key: 'codec_name', values: ['mp3', 'aac'] },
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
});
