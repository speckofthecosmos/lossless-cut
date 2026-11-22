import { describe, expect, test } from 'vitest';

import { parseFfconcat } from './ffconcat';


describe('parseFfconcat', () => {
  test('files with directives, comments and blank lines', () => {
    expect(parseFfconcat([
      'ffconcat version 1.0',
      '# a comment',
      '',
      'file a.mp4',
      'duration 4',
      'file b.mp4',
      'inpoint 2.5',
      'outpoint 3.5',
      'file c.mp4',
    ].join('\n'))).toStrictEqual([
      { path: 'a.mp4', duration: 4 },
      { path: 'b.mp4', inpoint: 2.5, outpoint: 3.5 },
      { path: 'c.mp4' },
    ]);
  });

  test('quoting, escaping, file: prefix and CRLF', () => {
    expect(parseFfconcat([
      String.raw`file 'file:/some dir/it'\''s.mp4'`,
      String.raw`file /other\ dir/x.mp4`,
      String.raw`file 'C:\Videos\a b.mp4'`,
    ].join('\r\n')).map((p) => p.path)).toStrictEqual([
      '/some dir/it\'s.mp4',
      '/other dir/x.mp4',
      String.raw`C:\Videos\a b.mp4`,
    ]);
  });

  test('ignores directives before the first file and unknown directives', () => {
    expect(parseFfconcat('duration 3\nstream\nfile a.mp4\noption foo bar\nduration x\n')).toStrictEqual([{ path: 'a.mp4', duration: undefined }]);
  });
});
