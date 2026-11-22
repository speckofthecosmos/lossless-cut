import type { CSSProperties, MouseEventHandler } from 'react';
import { memo, useRef, useMemo, useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { FaExclamationTriangle, FaFile, FaLayerGroup, FaRedo, FaTimes } from 'react-icons/fa';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';

import useContextMenu from '../hooks/useContextMenu';
import { dangerColor, primaryColor, primaryTextColor, warningColor } from '../colors';
import { isFfconcatPath } from '../../../common/util';

function BatchFile({ path, index, isOpen, isSelected, name, onSelect, onDelete, onGroup, onUngroup, dragging, showThumbnail, thumbnailUrl, onThumbnailVisible, onThumbnailHidden, info }: {
  path: string,
  index: number,
  isOpen?: boolean,
  isSelected?: boolean,
  name: string,
  onSelect?: (a: string, modifiers: { toggle: boolean, range: boolean }) => void,
  onDelete?: (a: string) => void,
  onGroup?: (() => void) | undefined,
  onUngroup?: (paths: string[]) => void,
  dragging?: boolean,
  /** What was found about the file (see BatchFilesList) */
  info?: { tooltip: string, subtitle?: string | undefined, loop: boolean, mismatch: boolean } | undefined,
  showThumbnail?: boolean,
  thumbnailUrl?: string | undefined,
  onThumbnailVisible?: (a: string) => void,
  onThumbnailHidden?: (a: string) => void,
}) {
  const ref = useRef<HTMLDivElement | null>(null);

  const { t } = useTranslation();
  const isGroup = isFfconcatPath(path);
  const FileIcon = isGroup ? FaLayerGroup : FaFile;
  const contextMenuTemplate = useMemo(() => [
    { label: t('Remove'), click: () => onDelete?.(path) },
    { label: t('Group selected files into one item'), enabled: onGroup != null, click: () => onGroup?.() },
    ...(isGroup ? [{ label: t('Ungroup'), click: () => onUngroup?.([path]) }] : []),
  ], [t, onGroup, isGroup, onDelete, path, onUngroup]);

  useContextMenu(ref, contextMenuTemplate);

  const sortable = useSortable({
    id: path,
    transition: {
      duration: 150,
      easing: 'ease-in-out',
    },
  });

  // Only render a thumbnail when the row is (nearly) visible, because the list can have hundreds of files
  useEffect(() => {
    const node = ref.current;
    if (!showThumbnail || !onThumbnailVisible || !onThumbnailHidden || !node) return undefined;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) onThumbnailVisible(path);
      else onThumbnailHidden(path);
    }, { rootMargin: '100px' });
    observer.observe(node);
    return () => {
      observer.disconnect();
      onThumbnailHidden(path);
    };
  }, [showThumbnail, onThumbnailVisible, onThumbnailHidden, path]);

  const setRef = useCallback((node: HTMLDivElement | null) => {
    sortable.setNodeRef(node);
    ref.current = node;
  }, [sortable]);

  const style = useMemo<CSSProperties>(() => ({
    visibility: sortable.isDragging ? 'hidden' : undefined,
    opacity: dragging ? 0.6 : 1,
    transform: CSS.Transform.toString(sortable.transform),
    transition: sortable.transition,
    background: isSelected ? 'var(--gray-7)' : undefined,
    cursor: dragging ? 'grabbing' : 'default',
    fontSize: 13,
    padding: '.2em .2em .2em .4em',
    display: 'flex',
    alignItems: 'center',
    alignContent: 'flex-start',
    borderRight: `.3em solid ${isOpen ? primaryColor : 'transparent'}`,
  }), [sortable.isDragging, sortable.transform, sortable.transition, dragging, isSelected, isOpen]);

  const handleClick = useCallback<MouseEventHandler<HTMLDivElement>>((e) => {
    onSelect?.(path, { toggle: e.metaKey || e.ctrlKey, range: e.shiftKey });
    e.currentTarget.blur();
  }, [onSelect, path]);

  const handleDeleteClick = useCallback<MouseEventHandler<SVGElement>>((e) => {
    e.stopPropagation();
    onDelete?.(path);
    e.currentTarget.blur();
  }, [onDelete, path]);

  return (
    <div
      {...sortable.attributes}
      {...sortable.listeners}
      ref={setRef}
      role="button"
      tabIndex={-1}
      style={style}
      title={info?.tooltip ? `${path}\n${info.tooltip}` : path}
      onClick={handleClick}
    >
      {showThumbnail ? (
        // fixed size so the rows don't change height when the thumbnails arrive
        <div style={{ width: '4em', height: '2.3em', flexShrink: 0, marginRight: '.3em', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--gray-4)', borderRadius: '.2em', overflow: 'hidden' }}>
          {thumbnailUrl != null ? (
            <img src={thumbnailUrl} alt="" draggable={false} style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
          ) : (
            <FileIcon style={{ color: isSelected ? primaryTextColor : 'var(--gray-9)', fontSize: '1em' }} />
          )}
        </div>
      ) : (
        <FileIcon style={{ color: isSelected ? primaryTextColor : undefined, flexShrink: 0, fontSize: '1em', marginRight: '.1em' }} />
      )}
      <div style={{ flexShrink: 0, marginRight: '.1em' }}>{index + 1}.</div>
      <div style={{ whiteSpace: 'nowrap', overflow: 'hidden', direction: 'rtl' }}>
        <span style={{ direction: 'ltr', unicodeBidi: 'isolate', display: 'inline-block' }}>{name}</span>
      </div>
      {info?.subtitle != null && <div style={{ flexShrink: 0, marginLeft: '.4em', color: 'var(--gray-11)', fontSize: '.9em' }}>{info.subtitle}</div>}
      <div style={{ flexGrow: 1 }} />
      {info?.loop && <FaRedo aria-label={t('Repeated loop')} style={{ flexShrink: 0, fontSize: '.8em', marginLeft: '.3em', color: 'var(--gray-11)' }} />}
      {info?.mismatch && <FaExclamationTriangle aria-label={t('Doesn\'t match the rest')} style={{ flexShrink: 0, fontSize: '.8em', marginLeft: '.3em', color: warningColor }} />}
      {onDelete && <FaTimes style={{ color: dangerColor, fontSize: '.9em', marginRight: '-.3em', flexShrink: 0, cursor: 'pointer', padding: '.3em' }} role="button" onClick={handleDeleteClick} />}
    </div>
  );
}

export default memo(BatchFile);
