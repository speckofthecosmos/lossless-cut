import { describe, expect, test } from 'vitest';

import { formatFfconcat, formatFfconcatPart, isGroupCacheDirName, parseFfconcat, parseFfconcatCacheDir, parseFfconcatEdit, parseFfconcatItems } from './ffconcat';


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

describe('group part sources and cache folder', () => {
  test('round trip', () => {
    const parts = [
      { path: '/cache/00001.mp4', duration: 2, source: { path: '/clips/a b.mp4', start: 0.5, end: 2.5, loopRemoved: true, how: 'reencode-cut' as const } },
      { path: '/clips/c.mp4', duration: 1.5, outpoint: 1.499999, source: { path: '/clips/c.mp4', start: 0, end: 1.5, loopRemoved: true, how: 'copy' as const } },
      { path: '/clips/d.mp4', duration: 3 },
    ];
    const text = formatFfconcat({ parts, items: ['/clips/a b.mp4'], cacheDir: '/cache' });
    expect(text).toContain("#llc-part '/clips/a b.mp4' 0.500000 2.500000 1 reencode-cut\nfile 'file:/cache/00001.mp4'");
    expect(parseFfconcat(text)).toStrictEqual(parts.map((part) => ({ ...part, outpoint: part.outpoint != null ? 1.499999 : undefined, duration: part.duration })).map(({ outpoint, ...rest }) => (outpoint != null ? { ...rest, outpoint } : rest)));
    expect(parseFfconcatCacheDir(text)).toBe('/cache');
  });

  test('an unknown part comment is ignored', () => {
    expect(parseFfconcat("#llc-part '/a.mp4' 0 1 0 sideways\nfile b.mp4")).toStrictEqual([{ path: 'b.mp4' }]);
    expect(parseFfconcatCacheDir('file b.mp4')).toBeUndefined();
  });
});

test('the edit is saved in the list file', () => {
  const edit = JSON.stringify({ items: [{ kind: 'clip', id: 'i1', path: "/a/it's.mp4", duration: 2 }], nextId: 2 });
  expect(parseFfconcatEdit(formatFfconcat({ parts: [], items: [], isList: true, edit }))).toBe(edit);
});

test('a group\'s folder of re-encoded parts is named after the group file', () => {
  expect(isGroupCacheDirName('clip-group-1795404336102', 'clip-group.ffconcat')).toBe(true);
  expect(isGroupCacheDirName('clip-group-2-1795404336102', 'clip-group-2.ffconcat')).toBe(true);
  // whatever an imported file says its folder is
  expect(isGroupCacheDirName('Documents', 'clip-group.ffconcat')).toBe(false);
  expect(isGroupCacheDirName('other-group-1795404336102', 'clip-group.ffconcat')).toBe(false);
  expect(isGroupCacheDirName('clip-group-', 'clip-group.ffconcat')).toBe(false);
  expect(isGroupCacheDirName('clip-group-12x', 'clip-group.ffconcat')).toBe(false);
  expect(isGroupCacheDirName('..', '.ffconcat')).toBe(false);
});
