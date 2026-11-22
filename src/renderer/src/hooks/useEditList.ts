import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import i18n from 'i18next';
import pMap from 'p-map';
import { useDebounce } from 'use-debounce';

import type { BatchFile } from '../types';
import type { SetWorking } from './useLoading';
import type { ConcatPiece } from './useFfmpegOperations';
import type { FfconcatPart } from '../util/ffconcat';
import { formatFfconcat } from '../util/ffconcat';
import { getPartLength } from '../util/series';
import { getSuffixedOutPath, unlinkWithRetry, html5ifiedPrefix, html5dummySuffix } from '../util';
import { basename, join } from '../util/path';
import mainApi from '../mainApi';

const { writeFile, rm } = window.require('node:fs/promises');
const { tmpdir }: { tmpdir: () => string } = window.require('node:os');

// The edit list: everything in the batch file list, top to bottom, is the output. It is played and exported as one file,
// a group of all the items (see useBatchFileGroups), rewritten (and reopened) shortly after every change to the list.
// What has to be re-encoded so that the items join is re-encoded once and reused when the list changes.
export default function useEditList({ enabled, batchFiles, customOutDir, ensureWritableOutDir, getItemPieces, prepareConcatPieces, openListFile, closeListFile, workingRef, setWorking, setProgress, handleError }: {
  enabled: boolean,
  batchFiles: BatchFile[],
  customOutDir: string | undefined,
  ensureWritableOutDir: (a: { inputPath?: string | undefined, outDir: string | undefined }) => Promise<string | undefined>,
  getItemPieces: (path: string) => Promise<ConcatPiece[]>,
  prepareConcatPieces: (a: { pieces: ConcatPiece[], tmpDir: string, copyWhole: boolean, onProgress: (p: number) => void, cache?: Map<string, string> | undefined }) => Promise<{ entries: FfconcatPart[] }>,
  openListFile: (path: string) => Promise<void>,
  closeListFile: () => void,
  workingRef: RefObject<boolean>,
  setWorking: SetWorking,
  setProgress: (p: number | undefined) => void,
  handleError: (a: { title?: string | undefined, err?: unknown }) => void,
}) {
  const [listPath, setListPath] = useState<string>();
  // where each item starts in the output (seconds), for seeking to it
  const [itemStarts, setItemStarts] = useState<Map<string, number>>(new Map());
  const cacheRef = useRef(new Map<string, string>());
  const cacheDirRef = useRef<string | undefined>(undefined);
  const listPathRef = useRef<string | undefined>(undefined);
  const [debouncedBatchFiles] = useDebounce(batchFiles, 300);

  const removeListFiles = useCallback(async () => {
    const path = listPathRef.current;
    listPathRef.current = undefined;
    setListPath(undefined);
    cacheRef.current.clear();
    if (path != null) {
      const madeFiles = [path, getSuffixedOutPath({ customOutDir, filePath: path, nameSuffix: `${html5ifiedPrefix}${html5dummySuffix}.mkv` })];
      await pMap(madeFiles, async (p) => { if (await mainApi.pathExists(p)) await unlinkWithRetry(p).catch(console.warn); }, { concurrency: 1 });
    }
    if (cacheDirRef.current != null) await rm(cacheDirRef.current, { recursive: true, force: true }).catch(console.warn);
    cacheDirRef.current = undefined;
  }, [customOutDir]);

  const buildingRef = useRef<Promise<void> | undefined>(undefined);
  const build = useCallback(async (items: BatchFile[]) => {
    if (items.length === 0) {
      closeListFile();
      await removeListFiles();
      return;
    }
    // wait for whatever the app is doing (e.g. opening or exporting a file)
    while (workingRef.current) await new Promise((resolve) => { setTimeout(resolve, 300); }); // eslint-disable-line no-await-in-loop
    try {
      setWorking({ text: i18n.t('Putting the list together') });
      const itemPieces = await pMap(items, async ({ path }) => getItemPieces(path), { concurrency: 4 });
      const pieces = itemPieces.flat();

      const firstSource = pieces[0]!.source?.path ?? pieces[0]!.path;
      if (listPathRef.current == null) {
        // Like the other files LosslessCut makes: in the working directory if set, else next to the first file, so exports go there too
        const outDir = await ensureWritableOutDir({ inputPath: firstSource, outDir: customOutDir });
        let path = '';
        for (let n = 1; !path || await mainApi.pathExists(path); n += 1) { // eslint-disable-line no-await-in-loop
          path = getSuffixedOutPath({ customOutDir: outDir, filePath: firstSource, nameSuffix: `list${n > 1 ? `-${n}` : ''}.ffconcat` });
        }
        listPathRef.current = path;
        cacheDirRef.current = join(tmpdir(), 'LosslessCut', `${basename(path).replace(/\.ffconcat$/, '')}-${Date.now()}`);
      }
      const path = listPathRef.current;

      setProgress(0);
      setWorking({ text: i18n.t('Putting the list together: re-encoding what doesn\'t join as it is (the original files are not changed)') });
      const { entries } = await prepareConcatPieces({ pieces, tmpDir: cacheDirRef.current!, copyWhole: false, onProgress: setProgress, cache: cacheRef.current });

      const starts = new Map<string, number>();
      let t = 0;
      let entryIndex = 0;
      items.forEach(({ path: itemPath }, i) => {
        starts.set(itemPath, t);
        itemPieces[i]!.forEach(() => {
          t += getPartLength(entries[entryIndex]!);
          entryIndex += 1;
        });
      });

      await writeFile(path, formatFfconcat({ parts: entries, items: items.map((item) => item.path), cacheDir: cacheDirRef.current, isList: true }));
      // the FFmpeg-assisted preview of the previous list has the wrong length
      const dummyPath = getSuffixedOutPath({ customOutDir, filePath: path, nameSuffix: `${html5ifiedPrefix}${html5dummySuffix}.mkv` });
      if (await mainApi.pathExists(dummyPath)) await unlinkWithRetry(dummyPath);
      setItemStarts(starts);
      setListPath(path);
      setWorking(undefined);
      setProgress(undefined);
      await openListFile(path);
    } catch (err) {
      handleError({ title: i18n.t('Failed to put the list together'), err });
    } finally {
      setWorking(undefined);
      setProgress(undefined);
    }
  }, [closeListFile, customOutDir, ensureWritableOutDir, getItemPieces, handleError, openListFile, prepareConcatPieces, removeListFiles, setProgress, setWorking, workingRef]);

  // rebuild when the list changes, and only then (one build at a time; the last change wins)
  const buildRef = useRef(build);
  useEffect(() => {
    buildRef.current = build;
  }, [build]);
  const pendingRef = useRef<BatchFile[] | undefined>(undefined);
  useEffect(() => {
    if (!enabled) return;
    pendingRef.current = debouncedBatchFiles;
    if (buildingRef.current != null) return;
    buildingRef.current = (async () => {
      while (pendingRef.current != null) {
        const items = pendingRef.current;
        pendingRef.current = undefined;
        await buildRef.current(items); // eslint-disable-line no-await-in-loop
      }
      buildingRef.current = undefined;
    })();
  }, [debouncedBatchFiles, enabled]);

  // when the app closes
  const removeListFilesRef = useRef(removeListFiles);
  useEffect(() => {
    removeListFilesRef.current = removeListFiles;
  }, [removeListFiles]);
  useEffect(() => () => {
    removeListFilesRef.current().catch(console.error);
  }, []);

  return { listPath, itemStarts };
}
