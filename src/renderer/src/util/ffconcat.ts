// FFmpeg concat demuxer scripts ("ffconcat" files), see https://ffmpeg.org/ffmpeg-formats.html#concat-1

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
