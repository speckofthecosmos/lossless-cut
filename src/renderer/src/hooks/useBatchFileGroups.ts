import type { Dispatch, RefObject, SetStateAction } from 'react';
import { useCallback } from 'react';
import i18n from 'i18next';
import pMap from 'p-map';
import type { SweetAlertOptions } from 'sweetalert2';

import type { BatchFile } from '../types';
import type { WithErrorHandling } from './useErrorHandling';
import type { SetWorking } from './useLoading';
import type { ClipAnalysis } from './useBatchAnalysis';
import type { ConcatPiece } from './useFfmpegOperations';
import type { FfconcatPart } from '../util/ffconcat';
import { formatFfconcat, isFfconcatList, isGroupCacheDirName, parseFfconcat, parseFfconcatCacheDir, parseFfconcatItems } from '../util/ffconcat';
import { readFileFfprobeMeta } from '../ffmpeg';
import type { FileFfprobeMeta } from '../ffmpeg';
import { getSuffixedOutPath, unlinkWithRetry, html5ifiedPrefix, html5dummySuffix } from '../util';
import { basename, dirname, join, resolve } from '../util/path';
import { summarizeGroup } from '../util/series';
import { formatDuration } from '../util/duration';
import { isFfconcatPath, parseFfprobeDuration } from '../../../common/util';
import { orderSeries } from '../../../common/seriesOrder';
import mainApi from '../mainApi';

const { readFile, writeFile, rm } = window.require('node:fs/promises');
const { tmpdir }: { tmpdir: () => string } = window.require('node:os');

const toBatchFile = (path: string): BatchFile => ({ path, name: basename(path) });

export type GroupSummary = ReturnType<typeof summarizeGroup>;

/** What a group is, in words (e.g. for the batch list row and when it is opened) */
export function describeGroup(summary: GroupSummary) {
  const lines = [i18n.t('{{count}} clips, {{duration}}, played one after the other.', { count: summary.clips, duration: formatDuration({ seconds: summary.duration, shorten: true }) })];
  if (summary.loopsRemoved > 0) lines.push(i18n.t('Repeated loop left out in {{count}} clips.', { count: summary.loopsRemoved }));
  if (summary.stills > 0) lines.push(i18n.t('{{count}} photos, made into video.', { count: summary.stills }));
  const reencoded = summary.reencodedMismatch + summary.reencodedCut + summary.reencodedAll; // (photos are counted on their own)
  if (reencoded === 0) lines.push(i18n.t('Nothing was re-encoded.'));
  else {
    const reasons = [
      ...(summary.reencodedMismatch > 0 ? [i18n.t('{{count}} to match the others', { count: summary.reencodedMismatch })] : []),
      ...(summary.reencodedCut > 0 ? [i18n.t('{{count}} to cut them exactly between keyframes', { count: summary.reencodedCut })] : []),
      ...(summary.reencodedAll > 0 ? [i18n.t('{{count}} because files of this format can only be joined by re-encoding them all', { count: summary.reencodedAll })] : []),
    ];
    lines.push(i18n.t('Re-encoded: {{reasons}}. Copied without re-encoding: {{copied}}. The original files are not changed.', { reasons: reasons.join(', '), copied: summary.copied }));
  }
  return lines.join(' ');
}

/** Reads a group file: its parts (with where they come from) and the batch list items it was made from */
export async function readGroup(path: string) {
  const text = await readFile(path, 'utf8');
  const parts: FfconcatPart[] = parseFfconcat(text).map((part) => ({ ...part, path: resolve(dirname(path), part.path) }));
  return { parts, items: parseFfconcatItems(text), cacheDir: parseFfconcatCacheDir(text), isList: isFfconcatList(text) };
}

// A group of batch list items is one item in the list, stored as an ffconcat file: a list of whole files that play back to back
// (see prepareConcatPieces). It opens, plays and exports like a single file. The original files are never changed: what has to be
// re-encoded (a file that doesn't match the others, a repeated loop cut out exactly) is written to a folder of the group's own.
export default function useBatchFileGroups({ batchFiles, setBatchFiles, selectedBatchFiles, setSelectedBatchFiles, filePath, customOutDir, ensureWritableOutDir, workingRef, setWorking, setProgress, withErrorHandling, showNotification, getAnalysis, prepareConcatPieces, getEdlFilePath, openFile }: {
  batchFiles: BatchFile[],
  setBatchFiles: Dispatch<SetStateAction<BatchFile[]>>,
  selectedBatchFiles: string[],
  setSelectedBatchFiles: Dispatch<SetStateAction<string[]>>,
  filePath: string | undefined,
  customOutDir: string | undefined,
  ensureWritableOutDir: (a: { inputPath?: string | undefined, outDir: string | undefined }) => Promise<string | undefined>,
  workingRef: RefObject<boolean>,
  setWorking: SetWorking,
  setProgress: (p: number | undefined) => void,
  withErrorHandling: WithErrorHandling,
  showNotification: (opts: SweetAlertOptions) => void,
  getAnalysis: (path: string) => Promise<ClipAnalysis>,
  prepareConcatPieces: (a: { pieces: ConcatPiece[], tmpDir: string, copyWhole: boolean, onProgress: (p: number) => void }) => Promise<{ entries: FfconcatPart[] }>,
  getEdlFilePath: (fp?: string, cod?: string) => string | undefined,
  openFile: (path: string) => Promise<void>,
}) {
  // the pieces of a batch list item: a file (without its repeated loop if `removeLoop`), or the parts of a group
  const getItemPieces = useCallback(async (path: string, { removeLoop = false, endTrimSeconds = 0 }: { removeLoop?: boolean, endTrimSeconds?: number | undefined } = {}): Promise<ConcatPiece[]> => {
    if (isFfconcatPath(path)) {
      const { parts } = await readGroup(path);
      return pMap(parts, async (part) => ({ path: part.path, ffprobeMeta: await readFileFfprobeMeta(part.path), outpoint: part.outpoint, source: part.source }), { concurrency: 2 });
    }
    let ffprobeMeta: FileFfprobeMeta;
    let duration: number;
    let keepRanges: { start: number, end: number }[] | undefined;
    if (removeLoop || endTrimSeconds > 0) ({ ffprobeMeta, duration, keepRanges } = await getAnalysis(path));
    else {
      // a whole file only needs to be probed, not checked (that can take a while for many files)
      ffprobeMeta = await readFileFfprobeMeta(path);
      duration = parseFfprobeDuration(ffprobeMeta.format.duration) ?? 0;
    }
    if (!removeLoop) keepRanges = undefined;
    const ranges = (keepRanges ?? [{ start: 0, end: duration }]).map((range) => ({ ...range }));
    // e.g. frames that the next clip of a series starts with
    if (endTrimSeconds > 0) ranges.at(-1)!.end = Math.max(ranges.at(-1)!.start, ranges.at(-1)!.end - endTrimSeconds);
    const isWhole = ranges.length === 1 && ranges[0]!.start === 0 && ranges[0]!.end >= duration;
    return ranges.map((range) => ({
      path,
      ffprobeMeta,
      ...(!isWhole && { trim: range }),
      source: { path, start: range.start, end: range.end, loopRemoved: keepRanges != null },
    }));
  }, [getAnalysis]);

  /** Makes a group of batch list items in this order and returns its path */
  const makeGroup = useCallback(async (items: string[], { endTrims = new Map<string, number>(), removeLoops, label }: { endTrims?: Map<string, number>, removeLoops: boolean, label: string }) => {
    setWorking({ text: `${label}: ${i18n.t('checking {{count}} files', { count: items.length })}` });
    const pieces = (await pMap(items, async (item) => getItemPieces(item, { removeLoop: removeLoops, endTrimSeconds: endTrims.get(item) }), { concurrency: 1 })).flat();
    const firstSource = pieces[0]!.source?.path ?? pieces[0]!.path;

    // Stored like the other files LosslessCut makes (project files, preview files): in the working directory if set, else next to the first file,
    // so that exports of the group go where exports of its first file would. Re-encoded parts go to a temporary folder.
    const outDir = await ensureWritableOutDir({ inputPath: firstSource, outDir: customOutDir });
    let groupPath = '';
    for (let n = 1; !groupPath || await mainApi.pathExists(groupPath); n += 1) { // eslint-disable-line no-await-in-loop
      groupPath = getSuffixedOutPath({ customOutDir: outDir, filePath: firstSource, nameSuffix: `group${n > 1 ? `-${n}` : ''}.ffconcat` });
    }
    const cacheDir = join(tmpdir(), 'LosslessCut', `${basename(groupPath).replace(/\.ffconcat$/, '')}-${Date.now()}`);

    setWorking({ text: `${label}: ${i18n.t('re-encoding the parts that need it (the original files are not changed)')}` });
    setProgress(0);
    try {
      const { entries } = await prepareConcatPieces({ pieces, tmpDir: cacheDir, copyWhole: false, onProgress: setProgress });
      const usesCache = entries.some((entry) => entry.path.startsWith(cacheDir));
      await writeFile(groupPath, formatFfconcat({ parts: entries, items, cacheDir: usesCache ? cacheDir : undefined }));
      return { groupPath, summary: summarizeGroup(entries) };
    } catch (err) {
      await rm(cacheDir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    } finally {
      setProgress(undefined);
    }
  }, [customOutDir, ensureWritableOutDir, getItemPieces, prepareConcatPieces, setProgress, setWorking]);

  /** Deletes the files LosslessCut made for a group (not the original files), unless the group is open */
  const removeGroupFiles = useCallback(async (groupPath: string) => {
    if (groupPath === filePath) return;
    const { items, cacheDir } = await readGroup(groupPath).catch(() => ({ items: undefined, cacheDir: undefined }));
    if (items == null) return; // not made by LosslessCut
    const madeFiles = [
      groupPath,
      getSuffixedOutPath({ customOutDir, filePath: groupPath, nameSuffix: `${html5ifiedPrefix}${html5dummySuffix}.mkv` }),
      getEdlFilePath(groupPath, customOutDir),
      getEdlFilePath(groupPath),
    ];
    await pMap([...new Set(madeFiles)].filter((path) => path != null), async (path) => {
      if (await mainApi.pathExists(path)) await unlinkWithRetry(path).catch((err: unknown) => console.warn('Failed to delete', path, err));
    }, { concurrency: 1 });
    // only a folder that LosslessCut made for this group (in its temporary folder, named after the group file), whatever the file says
    if (cacheDir != null && dirname(cacheDir) === join(tmpdir(), 'LosslessCut') && isGroupCacheDirName(basename(cacheDir), basename(groupPath))) {
      await rm(cacheDir, { recursive: true, force: true }).catch((err: unknown) => console.warn('Failed to delete', cacheDir, err));
    }
  }, [customOutDir, filePath, getEdlFilePath]);

  const replaceItems = useCallback((oldPaths: string[], newPaths: string[]) => {
    setBatchFiles((existing) => {
      const firstIndex = existing.findIndex(({ path }) => oldPaths.includes(path));
      const rest = existing.filter(({ path }) => !oldPaths.includes(path));
      const insertAt = firstIndex === -1 ? rest.length : firstIndex;
      return [...rest.slice(0, insertAt), ...newPaths.map((path) => toBatchFile(path)), ...rest.slice(insertAt)];
    });
    setSelectedBatchFiles(newPaths.slice(0, 1));
  }, [setBatchFiles, setSelectedBatchFiles]);

  const groupSelectedBatchFiles = useCallback(async () => {
    const items = batchFiles.filter(({ path }) => selectedBatchFiles.includes(path)).map(({ path }) => path); // in list order
    if (items.length < 2) {
      showNotification({ icon: 'info', text: i18n.t('Select two or more files in the batch list to group them (Shift-click or Ctrl/Cmd-click)') });
      return;
    }
    if (workingRef.current) return;
    try {
      await withErrorHandling(async () => {
        // tape them together as they are (Autojoin is the one that orders and leaves out loops)
        const { groupPath } = await makeGroup(items, { removeLoops: false, label: i18n.t('Grouping files') });
        replaceItems(items, [groupPath]);
      }, i18n.t('Failed to group files'));
    } finally {
      setWorking(undefined);
    }
  }, [batchFiles, makeGroup, replaceItems, selectedBatchFiles, setWorking, showNotification, withErrorHandling, workingRef]);

  // Puts the clips in order by matching how each ends with how the others start (loops left out), and makes one group per
  // run of clips that join confidently, in the overall best-guess order: where a join is only a guess, the next group starts.
  const openAsSeries = useCallback(async (paths?: string[]) => {
    const selected = batchFiles.filter(({ path }) => selectedBatchFiles.includes(path) && !isFfconcatPath(path)).map(({ path }) => path);
    const clips = paths ?? (selected.length > 1 ? selected : batchFiles.map(({ path }) => path).filter((path) => !isFfconcatPath(path)));
    if (clips.length === 0 || workingRef.current) return;
    try {
      await withErrorHandling(async () => {
        const label = i18n.t('Opening as a series');
        setWorking({ text: `${label}: ${i18n.t('checking {{count}} files', { count: clips.length })}` });
        setProgress(0);
        let done = 0;
        const analyses = await pMap(clips, async (path) => {
          const analysis = await getAnalysis(path);
          done += 1;
          setProgress(done / clips.length);
          return analysis;
        }, { concurrency: 4 });
        setProgress(undefined);

        const { groups, joins } = orderSeries(analyses.map(({ thumbs }) => thumbs));
        // frames at the end of a clip that the next clip starts with (overlapping recordings) are left out of the earlier clip
        const endTrims = new Map(joins.filter(({ confident, overlapFrames }) => confident && overlapFrames > 0).map(({ from, overlapFrames }) => [clips[from]!, overlapFrames / analyses[from]!.fps]));

        const groupPaths: string[] = [];
        const summaries: GroupSummary[] = [];
        for (const [n, group] of groups.entries()) {
          const groupItems = group.map((i) => clips[i]!);
          // eslint-disable-next-line no-await-in-loop
          const { groupPath, summary } = await makeGroup(groupItems, { endTrims, removeLoops: true, label: groups.length > 1 ? `${label} (${n + 1}/${groups.length})` : label });
          groupPaths.push(groupPath);
          summaries.push(summary);
        }
        replaceItems(clips, groupPaths);
        if (groupPaths.length > 1) {
          showNotification({ icon: 'info', timer: 15000, text: i18n.t('The clips were put in order and became {{count}} items in the list. A new item starts where the next clip is only the closest guess.', { count: groupPaths.length }) });
        }
        setWorking(undefined);
        await openFile(groupPaths[0]!);
      }, i18n.t('Failed to open as a series'));
    } finally {
      setWorking(undefined);
      setProgress(undefined);
    }
  }, [batchFiles, getAnalysis, makeGroup, openFile, replaceItems, selectedBatchFiles, setProgress, setWorking, showNotification, withErrorHandling, workingRef]);

  const ungroupBatchFiles = useCallback(async (paths: string[]) => {
    const groupPaths = paths.filter((path) => isFfconcatPath(path));
    if (groupPaths.length === 0) {
      showNotification({ icon: 'info', text: i18n.t('Select a group in the batch list to ungroup it') });
      return;
    }

    await withErrorHandling(async () => {
      const itemsByGroup = new Map(await pMap(groupPaths, async (groupPath): Promise<[string, string[]]> => {
        const { parts, items } = await readGroup(groupPath);
        if (items != null) return [groupPath, items];
        // an ffconcat file not made by LosslessCut: its files become the items, unless it plays only parts of them
        if (parts.some(({ inpoint, outpoint }) => inpoint != null || outpoint != null)) {
          throw new Error(i18n.t('This group plays only parts of its files, so it cannot be ungrouped into files: {{file}}', { file: basename(groupPath) }));
        }
        return [groupPath, parts.map(({ path }) => path)];
      }, { concurrency: 1 }));

      // the batch list can't hold the same file twice
      const existingPaths = new Set(batchFiles.map(({ path }) => path));
      const restored: string[] = [];
      const newBatchFiles = batchFiles.flatMap((batchFile) => {
        const items = itemsByGroup.get(batchFile.path);
        if (items == null) return [batchFile];
        const newItems = items.filter((path) => !existingPaths.has(path));
        newItems.forEach((path) => existingPaths.add(path));
        restored.push(...newItems);
        return newItems.map((path) => toBatchFile(path));
      });
      setBatchFiles(newBatchFiles);
      setSelectedBatchFiles(restored);

      await pMap(groupPaths, async (groupPath) => removeGroupFiles(groupPath), { concurrency: 1 });
    }, i18n.t('Failed to ungroup'));
  }, [batchFiles, removeGroupFiles, setBatchFiles, setSelectedBatchFiles, showNotification, withErrorHandling]);

  const ungroupSelectedBatchFiles = useCallback(async () => ungroupBatchFiles(selectedBatchFiles), [selectedBatchFiles, ungroupBatchFiles]);

  return { groupSelectedBatchFiles, ungroupBatchFiles, ungroupSelectedBatchFiles, openAsSeries, removeGroupFiles, getItemPieces };
}
