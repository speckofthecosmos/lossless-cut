import type { Dispatch, RefObject, SetStateAction } from 'react';
import { useCallback } from 'react';
import i18n from 'i18next';
import pMap from 'p-map';
import type { SweetAlertOptions } from 'sweetalert2';

import type { BatchFile } from '../types';
import type { WithErrorHandling } from './useErrorHandling';
import type { SetWorking } from './useLoading';
import { readFfconcatParts, readFileFfprobeMeta } from '../ffmpeg';
import type { FfconcatPart } from '../util/ffconcat';
import { formatFfconcat, parseFfconcatItems } from '../util/ffconcat';
import { getConcatProblems } from '../util/concat';
import { getSuffixedOutPath, unlinkWithRetry } from '../util';
import { basename } from '../util/path';
import { isDurationValid } from '../segments';
import { isFfconcatPath, parseFfprobeDuration } from '../../../common/util';
import { UserFacingError } from '../../errors';
import mainApi from '../mainApi';

const { readFile, writeFile } = window.require('node:fs/promises');

const toBatchFile = (path: string): BatchFile => ({ path, name: basename(path) });

// A group of batch list items is one item in the list, stored as an ffconcat file (the files to play in order),
// so that it opens, plays, exports and merges like a single file. Grouping never writes media.
export default function useBatchFileGroups({ batchFiles, setBatchFiles, selectedBatchFiles, setSelectedBatchFiles, filePath, customOutDir, ensureWritableOutDir, workingRef, setWorking, withErrorHandling, showNotification }: {
  batchFiles: BatchFile[],
  setBatchFiles: Dispatch<SetStateAction<BatchFile[]>>,
  selectedBatchFiles: string[],
  setSelectedBatchFiles: Dispatch<SetStateAction<string[]>>,
  filePath: string | undefined,
  customOutDir: string | undefined,
  ensureWritableOutDir: (a: { inputPath?: string | undefined, outDir: string | undefined }) => Promise<string | undefined>,
  workingRef: RefObject<boolean>,
  setWorking: SetWorking,
  withErrorHandling: WithErrorHandling,
  showNotification: (opts: SweetAlertOptions) => void,
}) {
  const groupSelectedBatchFiles = useCallback(async () => {
    const items = batchFiles.filter(({ path }) => selectedBatchFiles.includes(path)).map(({ path }) => path); // in list order
    if (items.length < 2) {
      showNotification({ icon: 'info', text: i18n.t('Select two or more files in the batch list to group them (Shift-click or Ctrl/Cmd-click)') });
      return;
    }
    if (workingRef.current) return;

    try {
      setWorking({ text: i18n.t('Grouping files') });
      await withErrorHandling(async () => {
        // a group in the selection contributes its files
        const parts = (await pMap(items, async (path): Promise<FfconcatPart[]> => (isFfconcatPath(path) ? readFfconcatParts(path) : [{ path }]), { concurrency: 1 })).flat();
        const partsMeta = await pMap(parts, async (part) => [part.path, { ffprobeMeta: await readFileFfprobeMeta(part.path) }] as const, { concurrency: 2 });

        // The files are played as one, so they must be of the same kind (the same check as when merging),
        // or else FFmpeg would silently skip or garble the ones that differ
        const mismatching = Object.keys(getConcatProblems(partsMeta));
        if (mismatching.length > 0) {
          throw new UserFacingError(i18n.t('Only files with the same codecs and parameters (resolution, frame rate, tracks etc.) can be grouped. These files differ from the first one: {{files}}', { files: mismatching.map((path) => basename(path)).join(', ') }));
        }

        const partsWithDuration = parts.map((part, i) => {
          const duration = part.duration ?? parseFfprobeDuration(partsMeta[i]![1].ffprobeMeta.format.duration);
          if (!isDurationValid(duration)) throw new UserFacingError(i18n.t('This file does not have a valid duration, so it cannot be grouped: {{file}}', { file: basename(part.path) }));
          return { ...part, duration };
        });

        // Stored like the other files LosslessCut makes (project files, preview files): in the working directory if set, else next to the first file,
        // so that exports of the group go where exports of its first file would go
        const firstPath = parts[0]!.path;
        const outDir = await ensureWritableOutDir({ inputPath: firstPath, outDir: customOutDir });
        let groupPath = '';
        for (let n = 1; !groupPath || await mainApi.pathExists(groupPath); n += 1) { // eslint-disable-line no-await-in-loop
          groupPath = getSuffixedOutPath({ customOutDir: outDir, filePath: firstPath, nameSuffix: `group${n > 1 ? `-${n}` : ''}.ffconcat` });
        }
        await writeFile(groupPath, formatFfconcat({ parts: partsWithDuration, items }));

        setBatchFiles((existing) => {
          const firstIndex = existing.findIndex(({ path }) => items.includes(path));
          const rest = existing.filter(({ path }) => !items.includes(path));
          return [...rest.slice(0, firstIndex), toBatchFile(groupPath), ...rest.slice(firstIndex)];
        });
        setSelectedBatchFiles([groupPath]);
      }, i18n.t('Failed to group files'));
    } finally {
      setWorking(undefined);
    }
  }, [batchFiles, customOutDir, ensureWritableOutDir, selectedBatchFiles, setBatchFiles, setSelectedBatchFiles, setWorking, showNotification, withErrorHandling, workingRef]);

  const ungroupBatchFiles = useCallback(async (paths: string[]) => {
    const groupPaths = paths.filter((path) => isFfconcatPath(path));
    if (groupPaths.length === 0) {
      showNotification({ icon: 'info', text: i18n.t('Select a group in the batch list to ungroup it') });
      return;
    }

    await withErrorHandling(async () => {
      const itemsByGroup = new Map(await pMap(groupPaths, async (groupPath): Promise<[string, { items: string[], own: boolean }]> => {
        const ownItems = parseFfconcatItems(await readFile(groupPath, 'utf8'));
        if (ownItems != null) return [groupPath, { items: ownItems, own: true }];
        // an ffconcat file not made by LosslessCut: its files become the items, unless it plays only parts of them
        const parts = await readFfconcatParts(groupPath);
        if (parts.some(({ inpoint, outpoint }) => inpoint != null || outpoint != null)) {
          throw new UserFacingError(i18n.t('This group plays only parts of its files, so it cannot be ungrouped into files: {{file}}', { file: basename(groupPath) }));
        }
        return [groupPath, { items: parts.map(({ path }) => path), own: false }];
      }, { concurrency: 1 }));

      // the batch list can't hold the same file twice
      const existingPaths = new Set(batchFiles.map(({ path }) => path));
      const newBatchFiles = batchFiles.flatMap((batchFile) => {
        const group = itemsByGroup.get(batchFile.path);
        if (group == null) return [batchFile];
        const newItems = group.items.filter((path) => !existingPaths.has(path));
        newItems.forEach((path) => existingPaths.add(path));
        return newItems.map((path) => toBatchFile(path));
      });
      setBatchFiles(newBatchFiles);
      setSelectedBatchFiles(itemsByGroup.values().flatMap(({ items }) => items).filter((path) => newBatchFiles.some((batchFile) => batchFile.path === path)).toArray());

      // Delete the group files LosslessCut made (grouping again makes a new one), but not the one that is open
      const ownGroupPaths = [...itemsByGroup].filter(([groupPath, { own }]) => own && groupPath !== filePath).map(([groupPath]) => groupPath);
      await pMap(ownGroupPaths, async (groupPath) => unlinkWithRetry(groupPath).catch((err: unknown) => console.warn('Failed to delete group file', groupPath, err)), { concurrency: 1 });
    }, i18n.t('Failed to ungroup'));
  }, [batchFiles, filePath, setBatchFiles, setSelectedBatchFiles, showNotification, withErrorHandling]);

  const ungroupSelectedBatchFiles = useCallback(async () => ungroupBatchFiles(selectedBatchFiles), [selectedBatchFiles, ungroupBatchFiles]);

  return { groupSelectedBatchFiles, ungroupBatchFiles, ungroupSelectedBatchFiles };
}
