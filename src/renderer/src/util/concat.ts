import type { FFprobeStream } from '../../../common/ffprobe';


export type ConcatProblemValue = string | number | undefined;

export type ConcatProblem = {
  index: number,
} & ({
  type: 'extraneous',
} | {
  type: 'parameter_mismatch',
  key: string,
  values: [ConcatProblemValue, ConcatProblemValue],
});

/**
Checks whether the files can be merged losslessly (concat demuxer with stream copy), by comparing each stream
of every file with the stream at the same index of the first file.
Returns the problems of each file (keyed by path). Files without problems are not included.
*/
export function getConcatProblems(files: (readonly [string, { ffprobeMeta: { streams: FFprobeStream[] } }])[]) {
  const problems: Record<string, ConcatProblem[]> = {};

  const [firstFile, ...allFilesExceptFirstFile] = files;
  if (firstFile == null) return problems;
  const [, firstFileMeta] = firstFile;

  function addProblem(path: string, error: ConcatProblem) {
    problems[path] ??= [];
    problems[path].push(error);
  }

  allFilesExceptFirstFile.forEach(([path, { ffprobeMeta: { streams } }]) => {
    streams.forEach((stream, i) => {
      const referenceStream = firstFileMeta.ffprobeMeta.streams[i];
      if (!referenceStream) {
        addProblem(path, { type: 'extraneous', index: stream.index });
        return;
      }
      // check all these parameters
      // avg_frame_rate is not checked, because it often differs slightly between files that merge fine https://github.com/mifi/lossless-cut/issues/2759
      (['codec_name', 'width', 'height', 'pix_fmt', 'level', 'profile', 'sample_fmt', 'r_frame_rate', 'time_base'] as const).forEach((key) => {
        const val = stream[key];
        const referenceVal = referenceStream[key];
        if (val !== referenceVal) {
          addProblem(path, { type: 'parameter_mismatch', index: stream.index, key, values: [String(val), referenceVal] });
        }
      });
    });
  });
  return problems;
}
