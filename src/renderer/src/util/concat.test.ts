import { test, expect, describe } from 'vitest';

import { getConcatProblems, getStreamRotation } from './concat';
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
