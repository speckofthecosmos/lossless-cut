import { describe, expect, test } from 'vitest';

import { formatFfconcat, formatFfconcatPart, parseFfconcat, parseFfconcatItems } from './ffconcat';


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

describe('formatFfconcat', () => {
  const parts = [
    { path: '/videos/it\'s a clip.mp4', duration: 2.7 },
    { path: String.raw`C:\Videos\b.mp4`, duration: 3, inpoint: 0.5, outpoint: 1.25 },
  ];
  const items = ['/videos/it\'s a clip.mp4', '/out/inner-group.ffconcat'];

  test('writes a script with quoted paths, directives and items', () => {
    expect(formatFfconcat({ parts, items })).toBe([
      'ffconcat version 1.0',
      String.raw`#llc-item '/videos/it'\''s a clip.mp4'`,
      "#llc-item '/out/inner-group.ffconcat'",
      String.raw`file 'file:/videos/it'\''s a clip.mp4'`,
      'duration 2.700000',
      String.raw`file 'file:C:\Videos\b.mp4'`,
      'inpoint 0.500000',
      'outpoint 1.250000',
      'duration 3.000000',
      '',
    ].join('\n'));
  });

  test('reads back what it wrote', () => {
    const text = formatFfconcat({ parts, items });
    expect(parseFfconcat(text)).toStrictEqual(parts);
    expect(parseFfconcatItems(text)).toStrictEqual(items);
  });

  test('a part without directives is just the file line', () => {
    expect(formatFfconcatPart({ path: '/a.mp4' })).toBe("file 'file:/a.mp4'");
  });

  test('scripts not made by LosslessCut have no items', () => {
    expect(parseFfconcatItems('ffconcat version 1.0\n# a comment\nfile a.mp4\n')).toBeUndefined();
  });
});
