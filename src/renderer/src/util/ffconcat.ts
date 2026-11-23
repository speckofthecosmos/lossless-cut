// FFmpeg concat demuxer scripts ("ffconcat" files), see https://ffmpeg.org/ffmpeg-formats.html#concat-1
// A group of files in the batch list ("virtual clip") is stored as one, so that it can be opened, exported and merged like a single file.

import { formatFfmpegNumber } from '../../../common/util';

/** How a part of a group came from its source file */
export type PartHow = 'copy' | 'reencode-cut' | 'reencode-mismatch' | 'reencode-all' | 'reencode-still';

export interface PartSource {
  /** The original file */
  path: string,
  /** The part of the original file it plays (seconds) */
  start: number,
  end: number,
  /** Whether a repeated loop of the original file was left out */
  loopRemoved: boolean,
  /** copied without re-encoding (possibly cut short at the end), or re-encoded: to cut it exactly between keyframes, to match the other files, because files of this format can only be joined by re-encoding them all, or a picture made into video */
  how: PartHow,
}

export interface FfconcatPart {
  path: string,
  duration?: number | undefined,
  inpoint?: number | undefined,
  outpoint?: number | undefined,
  /** Only in groups made by LosslessCut */
  source?: PartSource | undefined,
}

// Splits a line into words the way FFmpeg reads the script (av_get_token): whitespace separates words,
// a backslash escapes the next character, and '...' is taken literally
function tokenize(line: string) {
  const tokens: string[] = [];
  let token: string | undefined;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i]!;
    if (char === '\\' && i + 1 < line.length) {
      i += 1;
      token = (token ?? '') + line[i];
    } else if (char === '\'') {
      const end = line.indexOf('\'', i + 1);
      const quotedEnd = end === -1 ? line.length : end;
      token = (token ?? '') + line.slice(i + 1, quotedEnd);
      i = quotedEnd;
    } else if (/\s/.test(char)) {
      if (token != null) tokens.push(token);
      token = undefined;
    } else {
      token = (token ?? '') + char;
    }
  }
  if (token != null) tokens.push(token);
  return tokens;
}

function parseNumber(str: string | undefined) {
  if (str == null) return undefined;
  const num = Number(str);
  return Number.isFinite(num) ? num : undefined;
}

// Our own groups say where each part comes from (a comment line before the part)
const partKeyword = '#llc-part';
const partHows = new Set<string>(['copy', 'reencode-cut', 'reencode-mismatch', 'reencode-all', 'reencode-still']);

function parsePartSource(path: string, [start, end, loopRemoved, how]: string[]): PartSource | undefined {
  const startNum = parseNumber(start);
  const endNum = parseNumber(end);
  if (startNum == null || endNum == null || how == null || !partHows.has(how)) return undefined;
  return { path, start: startNum, end: endNum, loopRemoved: loopRemoved === '1', how: how as PartHow };
}

/** Returns the files of an ffconcat script in order. Paths are as written (minus a `file:` prefix), relative paths are relative to the script's folder */
export function parseFfconcat(text: string) {
  const parts: FfconcatPart[] = [];
  let source: PartSource | undefined;
  for (const line of text.split(/\r?\n/)) {
    const [keyword, arg, ...rest] = tokenize(line);
    const lastPart = parts.at(-1);
    if (keyword === partKeyword && arg != null) {
      source = parsePartSource(arg, rest);
    } else if (keyword === 'file' && arg != null) {
      parts.push({ path: arg.replace(/^file:/, ''), ...(source != null && { source }) });
      source = undefined;
    } else if (lastPart != null && keyword === 'duration') lastPart.duration = parseNumber(arg);
    else if (lastPart != null && keyword === 'inpoint') lastPart.inpoint = parseNumber(arg);
    else if (lastPart != null && keyword === 'outpoint') lastPart.outpoint = parseNumber(arg);
  }
  return parts;
}

// ...and keep their re-encoded parts in a folder of their own, removed with the group
const cacheKeyword = '#llc-cache';

// The batch file list as a whole (the edit) is stored like a group, marked as such
const listKeyword = '#llc-list';

// The edit itself (items, pieces, photos, groups) as JSON, so that the list file is also the saved project
const editKeyword = '#llc-edit';

/** The edit saved in a list file (JSON, see engine/editModel), if any */
export function parseFfconcatEdit(text: string) {
  for (const line of text.split(/\r?\n/)) {
    const [keyword, arg] = tokenize(line);
    if (keyword === editKeyword && arg != null) return arg;
  }
  return undefined;
}

/** Whether the file is the batch file list as a whole */
export const isFfconcatList = (text: string) => text.split(/\r?\n/).some((line) => tokenize(line)[0] === listKeyword);

/**
Whether a folder name is that of the folder LosslessCut makes for the re-encoded parts of this group file (`<group file name>-<time>`).
The folder named in a group file is deleted with the group, so the file's word for it is not enough (the file may come from anywhere).
*/
export function isGroupCacheDirName(dirName: string, groupFileName: string) {
  const prefix = `${groupFileName.replace(/\.ffconcat$/, '')}-`;
  return dirName.startsWith(prefix) && /^\d+$/.test(dirName.slice(prefix.length));
}

/** The folder of a group's re-encoded parts, if it has one */
export function parseFfconcatCacheDir(text: string) {
  for (const line of text.split(/\r?\n/)) {
    const [keyword, arg] = tokenize(line);
    if (keyword === cacheKeyword && arg != null) return arg;
  }
  return undefined;
}

// Our own groups also list the batch list items they were made from (a group can contain a group),
// so that ungrouping restores exactly those items. FFmpeg ignores lines starting with #
const itemKeyword = '#llc-item';

/** The batch list items a group was made from, or undefined if the script was not made by LosslessCut */
export function parseFfconcatItems(text: string) {
  const items = text.split(/\r?\n/).flatMap((line) => {
    const [keyword, arg] = tokenize(line);
    return keyword === itemKeyword && arg != null ? [arg] : [];
  });
  return items.length > 0 ? items : undefined;
}

// FFmpeg reads '...' literally, so a ' is written as '\''
const quote = (str: string) => `'${str.replaceAll('\'', String.raw`'\''`)}'`;

/** One file entry of an ffconcat script or a concat list */
export function formatFfconcatPart({ path, duration, inpoint, outpoint, source }: FfconcatPart) {
  return [
    ...(source != null ? [`${partKeyword} ${quote(source.path)} ${formatFfmpegNumber(source.start)} ${formatFfmpegNumber(source.end)} ${source.loopRemoved ? 1 : 0} ${source.how}`] : []),
    // `file:` so that a colon in the path (e.g. a Windows drive letter) isn't taken as a protocol
    `file ${quote(`file:${path}`)}`,
    ...(inpoint != null ? [`inpoint ${formatFfmpegNumber(inpoint)}`] : []),
    ...(outpoint != null ? [`outpoint ${formatFfmpegNumber(outpoint)}`] : []),
    // the concat demuxer needs every file's duration to know the total duration and to seek
    ...(duration != null ? [`duration ${formatFfmpegNumber(duration)}`] : []),
  ].join('\n');
}

/** A group's ffconcat script: the files to play in order (absolute paths), and the batch list items it was made from */
export function formatFfconcat({ parts, items, cacheDir, isList = false, edit }: { parts: FfconcatPart[], items: string[], cacheDir?: string | undefined, isList?: boolean, edit?: string | undefined }) {
  return [
    'ffconcat version 1.0',
    ...(isList ? [listKeyword] : []),
    ...(edit != null ? [`${editKeyword} ${quote(edit)}`] : []),
    ...items.map((item) => `${itemKeyword} ${quote(item)}`),
    ...(cacheDir != null ? [`${cacheKeyword} ${quote(cacheDir)}`] : []),
    ...parts.map((part) => formatFfconcatPart(part)),
    '',
  ].join('\n');
}
