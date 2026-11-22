import type { DragEventHandler } from 'react';
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { motion } from 'motion/react';
import { FaTimes, FaHatWizard, FaSortAlphaDown, FaSortAlphaUp } from 'react-icons/fa';
import { AiOutlineMergeCells } from 'react-icons/ai';
import type { DragEndEvent, DragStartEvent, UniqueIdentifier } from '@dnd-kit/core';
import { DndContext, closestCenter, PointerSensor, useSensor, useSensors, DragOverlay } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy, arrayMove } from '@dnd-kit/sortable';
import { restrictToVerticalAxis } from '@dnd-kit/modifiers';

import BatchFile from './BatchFile';
import { controlsBackground, darkModeTransition, primaryColor } from '../colors';
import type { BatchFile as BatchFileType } from '../types';
import useUserSettings from '../hooks/useUserSettings';
import useBatchThumbnails from '../hooks/useBatchThumbnails';
import type { BatchFindings } from '../hooks/useBatchAnalysis';
import { describeGroup, readGroup } from '../hooks/useBatchFileGroups';
import type { GroupSummary } from '../hooks/useBatchFileGroups';
import { summarizeGroup, describeConcatProblems } from '../util/series';
import { isFfconcatPath } from '../../../common/util';
import Button from './Button';


const iconStyle = {
  flexShrink: 0,
  color: 'var(--gray-12)',
  cursor: 'pointer',
  padding: '.2em .3em',
};

function BatchFilesList({ selectedBatchFiles, filePath, width, batchFiles, setBatchFiles, onBatchFileSelect, batchListRemoveFile, closeBatch, onMergeFilesClick, onGroupClick, onUngroupClick, onOpenAsSeriesClick, findings, onBatchConvertToSupportedFormatClick, onDrop }: {
  selectedBatchFiles: string[],
  filePath: string | undefined,
  width: number,
  batchFiles: BatchFileType[],
  setBatchFiles: (f: BatchFileType[]) => void,
  onBatchFileSelect: (f: string, modifiers: { toggle: boolean, range: boolean }) => void,
  batchListRemoveFile: (path: string | undefined) => void,
  closeBatch: () => void,
  onMergeFilesClick: () => void,
  onGroupClick: () => void,
  onUngroupClick: (paths: string[]) => void,
  onOpenAsSeriesClick: () => void,
  /** What the background check found (undefined if it is turned off) */
  findings: BatchFindings | undefined,
  onBatchConvertToSupportedFormatClick: () => void,
  onDrop: DragEventHandler<HTMLDivElement>,
}) {
  const { t } = useTranslation();
  const { springAnimation, simpleMode, batchThumbnailsEnabled } = useUserSettings();

  const [sortDesc, setSortDesc] = useState<boolean>();
  const [draggingId, setDraggingId] = useState<UniqueIdentifier | undefined>();

  const batchPaths = useMemo(() => batchFiles.map((f) => f.path), [batchFiles]);
  const { urls: thumbnailUrls, requestThumbnail, cancelThumbnail } = useBatchThumbnails({ paths: batchPaths, enabled: batchThumbnailsEnabled });

  const sortableList = batchFiles.map((batchFile) => ({ id: batchFile.path, batchFile }));

  // what each group is made of (read from its file)
  const [groupSummaries, setGroupSummaries] = useState<Map<string, GroupSummary>>(new Map());
  useEffect(() => {
    const missing = batchPaths.filter((path) => isFfconcatPath(path) && !groupSummaries.has(path));
    if (missing.length === 0) return;
    (async () => {
      const entries = await Promise.all(missing.map(async (path) => [path, summarizeGroup((await readGroup(path)).parts)] as const));
      setGroupSummaries((old) => new Map([...old, ...entries]));
    })().catch(console.error);
  }, [batchPaths, groupSummaries]);

  // What to say about each file: a short marker, and the details for the tooltip
  const getRowInfo = useCallback((path: string) => {
    const groupSummary = groupSummaries.get(path);
    if (groupSummary != null) return { tooltip: describeGroup(groupSummary), subtitle: t('{{count}} clips', { count: groupSummary.clips }), loop: false, mismatch: false };
    const finding = findings?.byPath.get(path);
    if (finding == null) return findings?.failed.has(path) ? { tooltip: t('Could not be checked'), loop: false, mismatch: false } : undefined;
    const { analysis, problems } = finding;
    const lines: string[] = [];
    if (analysis.loopLength != null) lines.push(t('Plays a {{seconds}} second loop more than once. The repeat is left out when opened as a series.', { seconds: analysis.loopLength.toFixed(1) }));
    else if (!analysis.loopChecked && analysis.thumbs.length > 0) lines.push(t('Longer than a minute, so not checked for a repeated loop.'));
    if (problems != null) lines.push(t('Doesn\'t match most of the other files ({{details}}). Re-encoded to match when opened as a series.', { details: describeConcatProblems(problems) }));
    return { tooltip: lines.join('\n'), loop: analysis.loopLength != null, mismatch: problems != null };
  }, [findings, groupSummaries, t]);

  const filesNotInGroups = batchPaths.filter((path) => !isFfconcatPath(path)).length;
  const summaryLine = useMemo(() => {
    if (findings == null || findings.total === 0) return undefined;
    if (findings.checked < findings.total) return t('Checking files: {{checked}} of {{total}}', { checked: findings.checked, total: findings.total });
    return [
      ...(findings.loops > 0 ? [t('{{count}} of {{total}} clips have a repeated loop', { count: findings.loops, total: findings.total })] : []),
      ...(findings.mismatching > 0 ? [t('{{count}} don\'t match the rest', { count: findings.mismatching })] : []),
      ...(findings.notCheckedForLoops > 0 ? [t('{{count}} too long to check for loops', { count: findings.notCheckedForLoops })] : []),
      ...(findings.failed.size > 0 ? [t('{{count}} could not be checked', { count: findings.failed.size })] : []),
    ].join(' · ') || t('No repeated loops, all files match');
  }, [findings, t]);

  const onSortClick = useCallback(() => {
    const newSortDesc = sortDesc == null ? false : !sortDesc;
    const sortedFiles = [...batchFiles];
    const order = newSortDesc ? -1 : 1;
    // natural language sort (numeric) https://github.com/mifi/lossless-cut/issues/844
    sortedFiles.sort((a, b) => order * a.name.localeCompare(b.name, 'en-US', { numeric: true }));
    setBatchFiles(sortedFiles);
    setSortDesc(newSortDesc);
  }, [batchFiles, setBatchFiles, sortDesc]);

  const SortIcon = sortDesc ? FaSortAlphaDown : FaSortAlphaUp;

  const sensors = useSensors(useSensor(PointerSensor, {
    activationConstraint: {
      distance: 10,
    },
  }));

  const handleDragStart = (event: DragStartEvent) => {
    setDraggingId(event.active.id);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    setDraggingId(undefined);
    const { active, over } = event;
    if (over != null && active.id !== over?.id) {
      const ids = sortableList.map((s) => s.id);
      const oldIndex = ids.indexOf(active.id as string);
      const newIndex = ids.indexOf(over.id as string);
      const newList = arrayMove(sortableList, oldIndex, newIndex);
      setBatchFiles(newList.map((item) => item.batchFile));
    }
  };

  const draggingFile = useMemo(() => sortableList.find((s) => s.id === draggingId), [sortableList, draggingId]);

  return (
    <motion.div
      className="no-user-select"
      style={{ width, background: controlsBackground, color: 'var(--gray-12)', borderRight: '1px solid var(--gray-7)', transition: darkModeTransition, display: 'flex', flexDirection: 'column', overflowY: 'hidden', overflowX: 'hidden', resize: 'horizontal' }}
      initial={{ x: -width }}
      animate={{ x: 0 }}
      exit={{ x: -width }}
      transition={springAnimation}
      onDrop={onDrop}
    >
      <div style={{ paddingBottom: '.5em', paddingTop: 0, paddingLeft: '.5em', display: 'flex', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', gap: '.2em' }}>
        <div style={{ fontSize: '.8em' }}>{t('Batch file list')}{batchFiles.length > 0 && ` (${batchFiles.length})`}</div>
        <div style={{ flexGrow: 1 }} />
        <FaHatWizard role="button" title={`${t('Convert to supported format')}...`} style={iconStyle} onClick={onBatchConvertToSupportedFormatClick} />
        <SortIcon role="button" title={t('Sort items')} style={iconStyle} onClick={onSortClick} />
        <AiOutlineMergeCells className={simpleMode ? 'export-animation' : undefined} role="button" title={`${t('Merge/concatenate files')}...`} style={{ ...iconStyle, color: 'white', background: primaryColor, borderRadius: '.5em' }} onClick={onMergeFilesClick} />
        <FaTimes role="button" title={t('Close batch')} style={{ ...iconStyle, fontSize: '1.1em', color: 'var(--gray-11)' }} onClick={closeBatch} />
      </div>

      {(summaryLine != null || filesNotInGroups > 1) && (
        <div style={{ padding: '0 .5em .5em .5em', display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '.3em .5em', fontSize: '.8em' }}>
          {summaryLine != null && <div style={{ color: 'var(--gray-11)', flexGrow: 1 }}>{summaryLine}</div>}
          {filesNotInGroups > 1 && (
            <Button style={{ fontSize: '1em', padding: '.2em .6em' }} title={t('Put the clips in order by matching how each one ends with how the next one starts, leave out repeated loops, and play them as one item. Where the next clip is only a guess, a new item starts.')} onClick={onOpenAsSeriesClick}>
              {t('Open as series')}
            </Button>
          )}
        </div>
      )}

      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd} onDragStart={handleDragStart} modifiers={[restrictToVerticalAxis]}>
        <SortableContext items={sortableList} strategy={verticalListSortingStrategy}>
          <div style={{ overflowX: 'hidden', overflowY: 'auto' }}>
            {sortableList.map(({ batchFile: { path, name } }, index) => (
              <BatchFile key={path} index={index} path={path} name={name} isSelected={selectedBatchFiles.includes(path)} isOpen={filePath === path} onSelect={onBatchFileSelect} onDelete={batchListRemoveFile} onGroup={selectedBatchFiles.length > 1 && selectedBatchFiles.includes(path) ? onGroupClick : undefined} onUngroup={onUngroupClick} showThumbnail={batchThumbnailsEnabled} thumbnailUrl={thumbnailUrls?.get(path)} onThumbnailVisible={requestThumbnail} onThumbnailHidden={cancelThumbnail} info={getRowInfo(path)} />
            ))}
          </div>
        </SortableContext>

        <DragOverlay>
          {draggingFile ? <BatchFile dragging index={sortableList.indexOf(draggingFile)} path={draggingFile.batchFile.path} name={draggingFile.batchFile.name} showThumbnail={batchThumbnailsEnabled} thumbnailUrl={thumbnailUrls?.get(draggingFile.batchFile.path)} /> : null}
        </DragOverlay>
      </DndContext>
    </motion.div>
  );
}

export default memo(BatchFilesList);
