// Pure planning for the sequence player (see sequencePlayer.ts): which parts of a sequence to have in the
// MediaSource buffer around the playhead, and where each part sits on the output clock.

export interface SequenceTiming {
  /** Where each part starts on the output clock (seconds) */
  starts: number[],
  /** Length of each part on the output clock (seconds) */
  lengths: number[],
}

export function getSequenceTiming(lengths: number[]): SequenceTiming {
  const starts: number[] = [];
  let t = 0;
  lengths.forEach((length) => {
    starts.push(t);
    t += length;
  });
  return { starts, lengths };
}

/** Index of the part playing at output time `t` (the last part for t at or after the end) */
export function getPartIndexAt({ starts, lengths }: SequenceTiming, t: number) {
  const index = starts.findIndex((start, i) => t < start + lengths[i]!);
  return index === -1 ? starts.length - 1 : index;
}

/**
Which parts to add to the buffer (the one at the playhead first, then the nearest) and which to remove,
so that `[t - behind, t + ahead]` is buffered and nothing outside `[t - keepBehind, t + keepAhead]` is kept.
*/
export function planBuffer(timing: SequenceTiming, { t, buffered, ahead = 30, behind = 5, keepAhead = 90, keepBehind = 30 }: {
  t: number,
  buffered: ReadonlySet<number>,
  ahead?: number,
  behind?: number,
  keepAhead?: number,
  keepBehind?: number,
}) {
  const { starts, lengths } = timing;
  const overlaps = (i: number, from: number, to: number) => starts[i]! < to && starts[i]! + lengths[i]! > from;
  const current = getPartIndexAt(timing, t);
  const wanted = starts.map((_s, i) => i).filter((i) => i === current || overlaps(i, t - behind, t + ahead));
  const distance = (i: number) => (i === current ? -1 : Math.min(Math.abs(starts[i]! - t), Math.abs(starts[i]! + lengths[i]! - t)));
  const toAdd = wanted.filter((i) => !buffered.has(i)).toSorted((a, b) => distance(a) - distance(b) || a - b);
  const toRemove = [...buffered].filter((i) => i !== current && !overlaps(i, t - keepBehind, t + keepAhead)).toSorted((a, b) => a - b);
  return { toAdd, toRemove };
}

/**
Remembers loaded part streams by key (e.g. a part's track), so that seeking back and forth doesn't load them again: the newest ones,
at most `maxEntries` of them and at most `maxBytes` of data in all (the oldest go first; the newest stays even if it alone is more).
*/
export function createStreamCache<T extends { data: { byteLength: number } } | undefined>({ maxEntries, maxBytes }: { maxEntries: number, maxBytes: number }) {
  const entries = new Map<string, { promise: Promise<T>, bytes: number }>();
  const trim = () => {
    let bytes = 0;
    entries.forEach((entry) => { bytes += entry.bytes; });
    for (const [key, entry] of entries) {
      if (entries.size <= 1 || (entries.size <= maxEntries && bytes <= maxBytes)) break;
      entries.delete(key);
      bytes -= entry.bytes;
    }
  };
  return async (key: string, load: () => Promise<T>) => {
    const cached = entries.get(key);
    if (cached != null) return cached.promise;
    const entry = { promise: load(), bytes: 0 };
    entries.set(key, entry);
    trim();
    // (a failed load is the caller's to handle)
    (async () => {
      const value = await entry.promise;
      if (entries.get(key) !== entry) return;
      entry.bytes = value?.data.byteLength ?? 0;
      trim();
    })().catch(() => undefined);
    return entry.promise;
  };
}
