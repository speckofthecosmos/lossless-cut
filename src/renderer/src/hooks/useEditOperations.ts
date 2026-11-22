import { useCallback, useRef, useState } from 'react';
import pMap from 'p-map';
import z from 'zod';
import type { SweetAlertOptions } from 'sweetalert2';

import type { EditState, FileAnalysis, OpResult } from '../engine/editModel';
import { addFiles, autojoin, cutAt, emptyEdit, getLeaves, group, move, remove, removeLoops, ungroup } from '../engine/editModel';
import { orderSeries } from '../../../common/seriesOrder';
import { loopThumbHeight, loopThumbWidth } from '../../../common/loopDetect';
import { readFileFfprobeMeta } from '../ffmpeg';
import type { ClipAnalysis } from './useBatchAnalysis';
import { parseFfprobeDuration } from '../../../common/util';

// One edit operation, as given through the HTTP API (action `editList`) or by a front end
const operationSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add'), paths: z.string().array(), index: z.number().optional() }),
  z.object({ op: z.literal('cut'), t: z.number() }),
  z.object({ op: z.literal('group'), ids: z.string().array() }),
  z.object({ op: z.literal('ungroup'), ids: z.string().array() }),
  z.object({ op: z.literal('remove'), ids: z.string().array() }),
  z.object({ op: z.literal('move'), ids: z.string().array(), index: z.number() }),
  z.object({ op: z.literal('autojoin'), ids: z.union([z.string().array(), z.literal('all')]).optional() }),
  z.object({ op: z.literal('removeLoops') }),
  z.object({ op: z.literal('undo') }),
  z.object({ op: z.literal('redo') }),
  z.object({ op: z.literal('clear') }),
]);
export type EditOperation = z.infer<typeof operationSchema>;

const isPicture = (formatName: string | undefined) => formatName != null && (formatName === 'image2' || formatName.endsWith('_pipe'));

const toFileAnalysis = (analysis: ClipAnalysis): FileAnalysis => ({ frames: analysis.frames, fps: analysis.fps, frameBytes: loopThumbWidth * loopThumbHeight, repeatStart: analysis.repeatStart });

/**
Holds the edit (engine/editModel) with undo and redo, and runs operations on it. The result of the last operation (or its refusal) is
on `window.llcEdit`, for the HTTP API's callers and the end-to-end tests.
*/
export default function useEditOperations({ getAnalysis, detectedFps, showNotification }: {
  getAnalysis: (path: string) => Promise<ClipAnalysis>,
  detectedFps: number | undefined,
  showNotification: (opts: SweetAlertOptions) => void,
}) {
  const [editState, setEditState] = useState<EditState>();
  const historyRef = useRef<{ undo: { state: EditState, label: string }[], redo: { state: EditState, label: string }[] }>({ undo: [], redo: [] });

  const runEditOperation = useCallback(async (raw: unknown) => {
    const operation = operationSchema.parse(raw);
    const current = editState ?? emptyEdit;
    const history = historyRef.current;
    let result: OpResult;

    if (operation.op === 'undo' || operation.op === 'redo') {
      const [from, to] = operation.op === 'undo' ? [history.undo, history.redo] : [history.redo, history.undo];
      const step = from.pop();
      if (step == null) result = { ok: false, reason: `Nothing to ${operation.op}` };
      else {
        to.push({ state: current, label: step.label });
        setEditState(step.state);
        result = { ok: true, state: step.state, selection: [], label: step.label, message: `${operation.op === 'undo' ? 'Undid' : 'Redid'} ${step.label}` };
      }
    } else {
      switch (operation.op) {
        case 'add': {
          const files = await pMap(operation.paths, async (path) => {
            const { format } = await readFileFfprobeMeta(path);
            return { path, duration: parseFfprobeDuration(format.duration), isPhoto: isPicture(format.format_name) };
          }, { concurrency: 4 });
          result = addFiles(current, files, operation.index);
          break;
        }
        case 'cut': {
          result = cutAt(current, operation.t, detectedFps ?? 30);
          break;
        }
        case 'group': {
          result = group(current, operation.ids);
          break;
        }
        case 'ungroup': {
          result = ungroup(current, operation.ids);
          break;
        }
        case 'remove': {
          result = remove(current, operation.ids);
          break;
        }
        case 'move': {
          result = move(current, operation.ids, operation.index);
          break;
        }
        case 'clear': {
          result = { ok: true, state: emptyEdit, selection: [], label: 'Clear', message: 'Cleared' };
          break;
        }
        case 'autojoin':
        case 'removeLoops': {
          // autojoin and removeLoops need each file's frames and loop (checked in the background as files arrive, see useBatchAnalysis)
          const paths = [...new Set(getLeaves(current.items).filter((leaf) => leaf.kind !== 'photo').map((leaf) => leaf.path))];
          const analyses = new Map(await pMap(paths, async (path) => [path, toFileAnalysis(await getAnalysis(path))] as const, { concurrency: 4 }));
          result = operation.op === 'removeLoops' ? removeLoops(current, analyses) : autojoin(current, operation.ids ?? 'all', analyses, orderSeries);
        }
      }
      if (result.ok) {
        history.undo.push({ state: current, label: result.label });
        history.redo = [];
        setEditState(result.state);
      }
    }

    Object.assign(window, { llcEdit: { state: result.ok ? result.state : current, last: result } });
    showNotification(result.ok ? { icon: 'success', text: result.message, timer: 4200 } : { icon: 'info', text: result.reason, timer: 2600 });
  }, [detectedFps, editState, getAnalysis, showNotification]);

  return { editState, runEditOperation };
}
