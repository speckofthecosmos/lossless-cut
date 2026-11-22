import { describe, expect, test } from 'vitest';

import { addFiles, autojoin, cutAt, editLength, emptyEdit, getLeaves, group, removeLoops, ungroup } from './editModel';
import type { EditState, FileAnalysis, OpResult } from './editModel';

const ok = (result: OpResult) => {
  if (!result.ok) throw new Error(result.reason);
  return result;
};

const withClips = () => ok(addFiles(emptyEdit, [
  { path: '/c/clip 10.mp4', duration: 4 },
  { path: '/c/Clip 2.mp4', duration: 2 },
  { path: '/c/clip 1.mp4', duration: 3 },
])).state;

describe('add', () => {
  test('sorted by name, natural number order, ignoring case; new ids from the counter', () => {
    const state = withClips();
    expect(getLeaves(state.items).map((leaf) => leaf.path)).toStrictEqual(['/c/clip 1.mp4', '/c/Clip 2.mp4', '/c/clip 10.mp4']);
    expect(state.items.map((item) => item.id)).toStrictEqual(['i1', 'i2', 'i3']);
    expect(state.nextId).toBe(4);
    expect(editLength(state)).toBe(9);
  });

  test('a photo is held 3 s and selected', () => {
    const result = ok(addFiles(withClips(), [{ path: '/p.jpg', isPhoto: true }], 1));
    expect(result.state.items[1]).toStrictEqual({ kind: 'photo', id: 'i4', path: '/p.jpg', duration: 3 });
    expect(result.selection).toStrictEqual(['i4']);
  });
});

describe('cut', () => {
  test('a clip becomes two pieces at a whole frame; both selected', () => {
    const result = ok(cutAt(withClips(), 1.234, 30));
    expect(result.state.items.slice(0, 2)).toStrictEqual([
      { kind: 'piece', id: 'i4', path: '/c/clip 1.mp4', in: 0, out: 37 / 30, fileDuration: 3 },
      { kind: 'piece', id: 'i5', path: '/c/clip 1.mp4', in: 37 / 30, out: 3, fileDuration: 3 },
    ]);
    expect(result.selection).toStrictEqual(['i4', 'i5']);
    expect(editLength(result.state)).toBeCloseTo(9);
  });

  test('a cut in the second item, and a cut of a piece', () => {
    const first = ok(cutAt(withClips(), 4, 30)); // 1 s into clip 2
    const second = ok(cutAt(first.state, 4.5, 30)); // 0.5 s into the second piece of clip 2
    expect(getLeaves(second.state.items).map((leaf) => (leaf.kind === 'piece' ? [leaf.in, leaf.out] : leaf.kind))).toStrictEqual(['clip', [0, 1], [1, 1.5], [1.5, 2], 'clip']);
  });

  test('no cut within 0.1 s of an edge', () => {
    expect(cutAt(withClips(), 0.05, 30)).toStrictEqual({ ok: false, reason: 'Too close to the edge of the strip: a piece must be at least 0.1 s' });
    expect(cutAt(withClips(), 2.95, 30).ok).toBe(false);
  });

  test('a cut inside a group stays in the group, which stays selected', () => {
    const grouped = ok(group(withClips(), ['i1', 'i2'])).state;
    const result = ok(cutAt(grouped, 4, 30));
    expect(result.state.items).toHaveLength(2);
    const [first] = result.state.items;
    expect(first?.kind === 'group' ? first.items.length : 0).toBe(3);
    expect(result.selection).toStrictEqual([first?.id]);
  });

  test('a photo splits its hold time', () => {
    const { state } = ok(addFiles(emptyEdit, [{ path: '/p.jpg', isPhoto: true }]));
    expect(ok(cutAt(state, 1, 30)).state.items.map((item) => item.kind === 'photo' && item.duration)).toStrictEqual([1, 2]);
  });
});

describe('tape', () => {
  test('group in list order where the first one was; a selected group nests; ungroup takes off one layer', () => {
    const state = withClips();
    const inner = ok(group(state, ['i3', 'i2']));
    expect(inner.state.items.map((item) => item.kind)).toStrictEqual(['clip', 'group']);
    const outer = ok(group(inner.state, ['i1', inner.selection[0]!]));
    expect(outer.state.items).toHaveLength(1);
    const back = ok(ungroup(outer.state, outer.selection));
    expect(back.state.items.map((item) => item.kind)).toStrictEqual(['clip', 'group']);
    expect(back.selection).toStrictEqual(['i1', inner.selection[0]]);
  });

  test('refusals', () => {
    expect(group(withClips(), ['i1'])).toStrictEqual({ ok: false, reason: 'Select two or more strips to tape together' });
    expect(ungroup(withClips(), ['i1'])).toStrictEqual({ ok: false, reason: 'Select a taped group to ungroup' });
  });
});

describe('autojoin', () => {
  // fake frames: one byte per frame, the value says which clip it is; the fake ordering reads the clip ids from the first frame
  const analyses = new Map<string, FileAnalysis>([
    ['/c/clip 1.mp4', { frames: new Uint8Array(90).fill(3), fps: 30, frameBytes: 1, repeatStart: 1.5 }],
    ['/c/Clip 2.mp4', { frames: new Uint8Array(60).fill(1), fps: 30, frameBytes: 1 }],
    ['/c/clip 10.mp4', { frames: new Uint8Array(120).fill(2), fps: 30, frameBytes: 1 }],
    ['/p.jpg', { frames: new Uint8Array(), fps: 30, frameBytes: 1 }],
  ]);
  // picture order by the value; 1 and 2 follow on, 3 follows nothing
  const orderSeries = (clips: Uint8Array[]) => {
    const byValue = clips.map((frames, i) => [frames[0] ?? 99, i] as const).toSorted((a, b) => a[0] - b[0]).map(([, i]) => i);
    return { groups: [byValue.slice(0, 2), byValue.slice(2)] };
  };

  test('loops cut to one pass by dropping the tail, runs taped, a lone clip stays loose, photos last, in place of the selection', () => {
    const state: EditState = ok(addFiles(withClips(), [{ path: '/p.jpg', isPhoto: true }], 1)).state; // clip 1, photo, clip 2, clip 10
    const result = ok(autojoin(state, 'all', analyses, orderSeries));
    const [run, lone, photo] = result.state.items;
    expect(run?.kind === 'group' && run.items.map((item) => item.kind !== 'group' && item.path)).toStrictEqual(['/c/Clip 2.mp4', '/c/clip 10.mp4']);
    expect(lone).toStrictEqual({ kind: 'piece', id: 'i5', path: '/c/clip 1.mp4', in: 0, out: 1.5, fileDuration: 3 });
    expect(photo!.kind).toBe('photo');
    expect(result.message).toBe('1 taped run, 1 loose clip, 1 photo, 1 loop cut out');
  });

  test('needs two clips; refuses when nothing would change', () => {
    expect(autojoin(withClips(), ['i1'], analyses, orderSeries)).toStrictEqual({ ok: false, reason: 'Autojoin needs two or more clips' });
    const noLoops = new Map([...analyses, ['/c/clip 1.mp4', { ...analyses.get('/c/clip 1.mp4')!, repeatStart: undefined }]]);
    const once = ok(autojoin(withClips(), 'all', noLoops, orderSeries));
    expect(autojoin(once.state, 'all', noLoops, orderSeries)).toStrictEqual({ ok: false, reason: 'Already in picture order: nothing to change' });
  });

  test('remove loops in place, also inside groups', () => {
    const grouped = ok(group(withClips(), ['i1', 'i2'])).state;
    const result = ok(removeLoops(grouped, analyses));
    expect(getLeaves(result.state.items).map((leaf) => leaf.kind)).toStrictEqual(['piece', 'clip', 'clip']);
  });
});
