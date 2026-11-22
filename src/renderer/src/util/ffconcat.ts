// FFmpeg concat demuxer scripts ("ffconcat" files), see https://ffmpeg.org/ffmpeg-formats.html#concat-1
// A group of files in the batch list ("virtual clip") is stored as one, so that it can be opened, exported and merged like a single file.

import { formatFfmpegNumber } from '../../../common/util';

export interface FfconcatPart {
  path: string,
  duration?: number | undefined,
  inpoint?: number | undefined,
  outpoint?: number | undefined,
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

/** Returns the files of an ffconcat script in order. Paths are as written (minus a `file:` prefix), relative paths are relative to the script's folder */
export function parseFfconcat(text: string) {
  const parts: FfconcatPart[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [keyword, arg] = tokenize(line);
    const lastPart = parts.at(-1);
    if (keyword === 'file' && arg != null) parts.push({ path: arg.replace(/^file:/, '') });
    else if (lastPart != null && keyword === 'duration') lastPart.duration = parseNumber(arg);
    else if (lastPart != null && keyword === 'inpoint') lastPart.inpoint = parseNumber(arg);
    else if (lastPart != null && keyword === 'outpoint') lastPart.outpoint = parseNumber(arg);
  }
  return parts;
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
export function formatFfconcatPart({ path, duration, inpoint, outpoint }: FfconcatPart) {
  return [
    // `file:` so that a colon in the path (e.g. a Windows drive letter) isn't taken as a protocol
    `file ${quote(`file:${path}`)}`,
    ...(inpoint != null ? [`inpoint ${formatFfmpegNumber(inpoint)}`] : []),
    ...(outpoint != null ? [`outpoint ${formatFfmpegNumber(outpoint)}`] : []),
    // the concat demuxer needs every file's duration to know the total duration and to seek
    ...(duration != null ? [`duration ${formatFfmpegNumber(duration)}`] : []),
  ].join('\n');
}

/** A group's ffconcat script: the files to play in order (absolute paths), and the batch list items it was made from */
export function formatFfconcat({ parts, items }: { parts: FfconcatPart[], items: string[] }) {
  return [
    'ffconcat version 1.0',
    ...items.map((item) => `${itemKeyword} ${quote(item)}`),
    ...parts.map((part) => formatFfconcatPart(part)),
    '',
  ].join('\n');
}
