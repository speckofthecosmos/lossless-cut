// The edit: one ordered list of items, which in order is the output video (strips, scissors and tape).
// Item kinds: a clip (a whole file), a piece (any other window onto a file), a photo (a still held for a duration) and a group
// (items taped together; groups can hold groups). Every operation is pure: (state, arguments) -> a new state, the selection
// afterwards, an undo label and a message, or a refusal with a reason. Undo is the caller's: keep the old states.
// Rules follow docs/behaviour-inventory.md (the mockup) where they concern the engine.

export interface Clip { kind: 'clip', id: string, path: string, duration: number }
export interface Piece { kind: 'piece', id: string, path: string, in: number, out: number, fileDuration: number }
export interface Photo { kind: 'photo', id: string, path: string, duration: number }
export interface Group { kind: 'group', id: string, items: Item[] }
export type Item = Clip | Piece | Photo | Group;
/** What plays: a clip, piece or photo */
export type Leaf = Clip | Piece | Photo;

export interface EditState {
  items: Item[],
  /** Only new item ids come from this counter */
  nextId: number,
}

export type OpResult = {
  ok: true,
  state: EditState,
  /** Ids of the top-level items selected afterwards */
  selection: string[],
  /** For undo/redo, e.g. "Cut" */
  label: string,
  message: string,
} | {
  ok: false,
  reason: string,
};

export const emptyEdit: EditState = { items: [], nextId: 1 };

/** The shortest piece a cut may leave (seconds) */
export const minPieceLength = 0.1;
/** How long a photo is held when it is brought in (seconds) */
export const defaultPhotoDuration = 3;

export function itemLength(item: Item): number {
  if (item.kind === 'clip' || item.kind === 'photo') return item.duration;
  if (item.kind === 'piece') return item.out - item.in;
  return item.items.reduce((sum, child) => sum + itemLength(child), 0);
}

export const editLength = (state: EditState) => state.items.reduce((sum, item) => sum + itemLength(item), 0);

/** The clips, pieces and photos in play order */
export function getLeaves(items: Item[]): Leaf[] {
  return items.flatMap((item) => (item.kind === 'group' ? getLeaves(item.items) : [item]));
}

/** The window of the file a clip or piece plays (seconds) */
export const getWindow = (leaf: Clip | Piece) => (leaf.kind === 'clip' ? { in: 0, out: leaf.duration } : { in: leaf.in, out: leaf.out });

const refuse = (reason: string): OpResult => ({ ok: false, reason });

function newIds(state: EditState, count: number) {
  return { ids: Array.from({ length: count }, (_x, i) => `i${state.nextId + i}`), nextId: state.nextId + count };
}

const naturalCompare = (a: string, b: string) => a.localeCompare(b, 'en-US', { numeric: true, sensitivity: 'base' });
const baseName = (path: string) => path.split(/[/\\]/).pop() ?? path;

/** Brings files in at `index` (default: the end), sorted by name in natural number order, ignoring case. Photos are held `defaultPhotoDuration` */
export function addFiles(state: EditState, files: { path: string, duration?: number | undefined, isPhoto?: boolean }[], index = state.items.length): OpResult {
  if (files.length === 0) return refuse('No files to add');
  const sorted = files.toSorted((a, b) => naturalCompare(baseName(a.path), baseName(b.path)));
  const { ids, nextId } = newIds(state, sorted.length);
  const added: Item[] = sorted.map((file, i) => (file.isPhoto
    ? { kind: 'photo', id: ids[i]!, path: file.path, duration: defaultPhotoDuration }
    : { kind: 'clip', id: ids[i]!, path: file.path, duration: file.duration ?? 0 }));
  const items = [...state.items.slice(0, index), ...added, ...state.items.slice(index)];
  const photos = added.filter((item) => item.kind === 'photo').length;
  // a new photo is selected after it lands; dropped clips are not
  return { ok: true, state: { items, nextId }, selection: photos === added.length ? ids : [], label: 'Add', message: `Added ${added.length} ${added.length === 1 ? 'item' : 'items'}` };
}

/** The leaf playing at output time `t`, its path of indexes, and the time within it */
export function findAtTime(items: Item[], t: number): { path: number[], leaf: Leaf, offset: number } | undefined {
  let start = 0;
  for (const [i, item] of items.entries()) {
    const length = itemLength(item);
    if (t < start + length || (i === items.length - 1 && t <= start + length)) {
      if (item.kind === 'group') {
        const inner = findAtTime(item.items, t - start);
        return inner && { ...inner, path: [i, ...inner.path] };
      }
      return { path: [i], leaf: item, offset: t - start };
    }
    start += length;
  }
  return undefined;
}

/** Replaces the item at `path` with `replacement` (any number of items), inside its group if it is in one */
function replaceAtPath(items: Item[], path: number[], replacement: Item[]): Item[] {
  const [i, ...rest] = path;
  if (rest.length === 0) return [...items.slice(0, i), ...replacement, ...items.slice(i! + 1)];
  const parent = items[i!] as Group;
  return [...items.slice(0, i), { ...parent, items: replaceAtPath(parent.items, rest, replacement) }, ...items.slice(i! + 1)];
}

/**
Cuts at output time `t`: the clip, piece or photo playing there becomes two. Cut points snap to whole frames of `fps`.
Inside a group both halves stay in the group (a new taped seam). A photo's hold time splits into two photos.
*/
export function cutAt(state: EditState, t: number, fps: number): OpResult {
  const snapped = Math.round(t * fps) / fps;
  const found = findAtTime(state.items, snapped);
  if (found == null) return refuse('Nothing to cut there');
  const { leaf, path } = found;
  const offset = Math.round(found.offset * fps) / fps;
  const length = itemLength(leaf);
  if (offset < minPieceLength - 1e-9 || length - offset < minPieceLength - 1e-9) return refuse(`Too close to the edge of the strip: a piece must be at least ${minPieceLength} s`);
  const { ids, nextId } = newIds(state, 2);
  let halves: Leaf[];
  if (leaf.kind === 'photo') {
    halves = [{ ...leaf, id: ids[0]!, duration: offset }, { ...leaf, id: ids[1]!, duration: length - offset }];
  } else {
    const window = getWindow(leaf);
    const fileDuration = leaf.kind === 'clip' ? leaf.duration : leaf.fileDuration;
    halves = [
      { kind: 'piece', id: ids[0]!, path: leaf.path, in: window.in, out: window.in + offset, fileDuration },
      { kind: 'piece', id: ids[1]!, path: leaf.path, in: window.in + offset, out: window.out, fileDuration },
    ];
  }
  const items = replaceAtPath(state.items, path, halves);
  // after a cut both halves are selected; a cut inside a group keeps the group selected
  const selection = path.length > 1 ? [items[path[0]!]!.id] : ids;
  return { ok: true, state: { items, nextId }, selection, label: 'Cut', message: `Cut ${baseName(leaf.path)} at ${offset.toFixed(2)} s` };
}

const topLevelInOrder = (state: EditState, ids: string[]) => state.items.filter((item) => ids.includes(item.id));

/** Tapes the selected top-level items together in list order, where the first one was. A selected group stays a group inside. */
export function group(state: EditState, ids: string[]): OpResult {
  const selected = topLevelInOrder(state, ids);
  if (selected.length < 2) return refuse('Select two or more strips to tape together');
  const created = newIds(state, 1);
  const groupId = created.ids[0]!;
  const { nextId } = created;
  const firstIndex = state.items.indexOf(selected[0]!);
  const rest = state.items.filter((item) => !selected.includes(item));
  const newGroup: Group = { kind: 'group', id: groupId, items: selected };
  const items = [...rest.slice(0, firstIndex), newGroup, ...rest.slice(firstIndex)];
  return { ok: true, state: { items, nextId }, selection: [groupId], label: 'Group', message: `Taped ${selected.length} strips together` };
}

/** Takes off one layer of tape: each selected group's items return to the list in its place (groups inside stay taped) */
export function ungroup(state: EditState, ids: string[]): OpResult {
  const groups = topLevelInOrder(state, ids).filter((item): item is Group => item.kind === 'group');
  if (groups.length === 0) return refuse('Select a taped group to ungroup');
  const items = state.items.flatMap((item) => (groups.includes(item as Group) ? (item as Group).items : [item]));
  return { ok: true, state: { ...state, items }, selection: groups.flatMap((g) => g.items.map((item) => item.id)), label: 'Ungroup', message: `Untaped ${groups.length} ${groups.length === 1 ? 'group' : 'groups'}` };
}

export function remove(state: EditState, ids: string[]): OpResult {
  const items = state.items.filter((item) => !ids.includes(item.id));
  if (items.length === state.items.length) return refuse('Select what to remove');
  return { ok: true, state: { ...state, items }, selection: [], label: 'Remove', message: `Removed ${state.items.length - items.length}` };
}

/** Moves the selected top-level items (in list order) to `index` in the list without them */
export function move(state: EditState, ids: string[], index: number): OpResult {
  const selected = topLevelInOrder(state, ids);
  if (selected.length === 0) return refuse('Select what to move');
  const rest = state.items.filter((item) => !selected.includes(item));
  const items = [...rest.slice(0, index), ...selected, ...rest.slice(index)];
  if (items.every((item, i) => item === state.items[i])) return refuse('Already there');
  return { ok: true, state: { ...state, items }, selection: selected.map((item) => item.id), label: 'Move', message: `Moved ${selected.length}` };
}

/** What Autojoin needs to know about each file: frames to compare, and the repeated loop if there is one (see analyzeClip) */
export interface FileAnalysis {
  /** Tiny greyscale frames of the whole file at `fps`, back to back (see orderSeries) */
  frames: Uint8Array,
  fps: number,
  /** Bytes per frame in `frames` */
  frameBytes: number,
  /** Where the copies of the loop start (seconds): keep [0, repeatStart) for one pass, if the file repeats a loop */
  repeatStart?: number | undefined,
}

/** The frames of a window of a file, for comparing it with others */
export function getWindowFrames(analysis: FileAnalysis, window: { in: number, out: number }) {
  const from = Math.round(window.in * analysis.fps);
  const to = Math.max(from, Math.round(window.out * analysis.fps));
  return analysis.frames.subarray(from * analysis.frameBytes, to * analysis.frameBytes);
}

/** A clip that repeats a loop, cut to one pass: the start stays, only the tail is dropped (so the file can still be copied untouched) */
function deloop(leaf: Clip, analysis: FileAnalysis | undefined, id: string): Leaf | undefined {
  if (analysis?.repeatStart == null || analysis.repeatStart >= leaf.duration - minPieceLength) return undefined;
  return { kind: 'piece', id, path: leaf.path, in: 0, out: Math.round(analysis.repeatStart * analysis.fps) / analysis.fps, fileDuration: leaf.duration };
}

/** Every clip that repeats a loop is cut to one pass in place, also inside groups */
export function removeLoops(state: EditState, analyses: ReadonlyMap<string, FileAnalysis>): OpResult {
  let { nextId } = state;
  let count = 0;
  const walk = (items: Item[]): Item[] => items.map((item) => {
    if (item.kind === 'group') return { ...item, items: walk(item.items) };
    if (item.kind !== 'clip') return item;
    const cut = deloop(item, analyses.get(item.path), `i${nextId}`);
    if (cut == null) return item;
    nextId += 1;
    count += 1;
    return cut;
  });
  const items = walk(state.items);
  if (count === 0) return refuse('No clip repeats a loop');
  return { ok: true, state: { items, nextId }, selection: [], label: 'Remove loops', message: `Cut ${count} repeated ${count === 1 ? 'loop' : 'loops'} to one pass` };
}

/** Same leaves in the same order with the same taping (ids of new groups don't matter) */
function sameShape(a: Item[], b: Item[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, i) => {
    const other = b[i]!;
    if (item.kind === 'group' || other.kind === 'group') return item.kind === 'group' && other.kind === 'group' && sameShape(item.items, other.items);
    return item.id === other.id;
  });
}

/** Orders clips by matching how each ends with how the others start, and splits them where a join is only a guess (see orderSeries) */
export type OrderSeries = (clips: Uint8Array[]) => { groups: number[][] };

/**
Autojoin the selected items (or all): every clip that repeats a loop is cut to one pass (tail dropped), the clips and pieces are put in
picture order, runs that follow on are taped into groups, a lone clip that follows nothing stays loose, photos go after the runs in
their order. The result replaces the selection where the first selected item was.
*/
export function autojoin(state: EditState, ids: string[] | 'all', analyses: ReadonlyMap<string, FileAnalysis>, orderSeries: OrderSeries): OpResult {
  const selected = ids === 'all' ? state.items : topLevelInOrder(state, ids);
  const leaves = getLeaves(selected);
  const videos = leaves.filter((leaf): leaf is Clip | Piece => leaf.kind !== 'photo');
  const photos = leaves.filter((leaf): leaf is Photo => leaf.kind === 'photo');
  if (videos.length < 2) return refuse('Autojoin needs two or more clips');

  let { nextId } = state;
  let loopsCut = 0;
  const prepared = videos.map((leaf) => {
    if (leaf.kind !== 'clip') return leaf;
    const cut = deloop(leaf, analyses.get(leaf.path), `i${nextId}`);
    if (cut == null) return leaf;
    nextId += 1;
    loopsCut += 1;
    return cut;
  });
  const frames = prepared.map((leaf) => {
    const analysis = analyses.get(leaf.path);
    return analysis != null ? getWindowFrames(analysis, getWindow(leaf as Clip | Piece)) : new Uint8Array();
  });
  const { groups } = orderSeries(frames);

  const result: Item[] = [];
  let runs = 0;
  let loose = 0;
  for (const run of groups) {
    const runItems = run.map((i) => prepared[i]!);
    if (runItems.length === 1) {
      result.push(runItems[0]!);
      loose += 1;
    } else {
      result.push({ kind: 'group', id: `i${nextId}`, items: runItems });
      nextId += 1;
      runs += 1;
    }
  }
  result.push(...photos);

  const firstIndex = state.items.indexOf(selected[0]!);
  const rest = state.items.filter((item) => !selected.includes(item));
  const items = [...rest.slice(0, firstIndex), ...result, ...rest.slice(firstIndex)];
  if (loopsCut === 0 && sameShape(items, state.items)) return refuse('Already in picture order: nothing to change');
  const parts = [`${runs} taped ${runs === 1 ? 'run' : 'runs'}`, `${loose} loose ${loose === 1 ? 'clip' : 'clips'}`];
  if (photos.length > 0) parts.push(`${photos.length} ${photos.length === 1 ? 'photo' : 'photos'}`);
  if (loopsCut > 0) parts.push(`${loopsCut} ${loopsCut === 1 ? 'loop' : 'loops'} cut out`);
  return { ok: true, state: { items, nextId }, selection: result.map((item) => item.id), label: 'Autojoin', message: parts.join(', ') };
}

/** What to play for each clip, piece and photo, in order: a whole file, a window of a file, or a picture held for a time */
export function getPlaySpecs(items: Item[]) {
  return getLeaves(items).map((leaf) => {
    if (leaf.kind === 'photo') return { id: leaf.id, path: leaf.path, still: leaf.duration, trim: undefined, source: { path: leaf.path, start: 0, end: leaf.duration, loopRemoved: false } };
    const window = getWindow(leaf);
    const fileDuration = leaf.kind === 'clip' ? leaf.duration : leaf.fileDuration;
    const isWhole = window.in <= 0 && window.out >= fileDuration;
    return { id: leaf.id, path: leaf.path, still: undefined, trim: isWhole ? undefined : { start: window.in, end: window.out }, source: { path: leaf.path, start: window.in, end: window.out, loopRemoved: false } };
  });
}
