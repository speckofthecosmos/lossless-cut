// Plays a sequence of files (parts) back to back in one <video> element at full quality, on one output clock:
// each part is stream copied to fragmented MP4 (one stream per track) and appended to MediaSource with its own timestampOffset,
// so seeking is native and instant and there is no gap or repeated frame where parts meet. Only the parts near the playhead are buffered.
// No UI: give it a <video> element. Measured (2026-11-22, 10 and 300 parts): seek 6-7 ms median, 12 ms max; every frame shown across part boundaries.

import { getPartIndexAt, getSequenceTiming, planBuffer } from './sequencePlan';

export interface SequencePart {
  path: string,
  /** Length on the output clock (seconds) */
  length: number,
  /** Stop reading the file here (seconds) */
  outpoint?: number | undefined,
}

export interface PartStream {
  data: Uint8Array<ArrayBuffer>,
  /** Time of the first frame in `data` (e.g. a B-frame delay); it is placed at the part's start */
  firstPts: number,
  /** e.g. 'video/mp4; codecs="avc1.64000d"' */
  mime: string,
}

export type LoadPartStream = (part: SequencePart, track: 'video' | 'audio') => Promise<PartStream | undefined>;

// The output clock starts this far into the media timeline, because MediaSource drops frames that would decode before 0
// (B-frames decode before they are shown, so a part placed at 0 would lose its first group of pictures)
export const sequenceLead = 0.25;

const whenUpdated = async (buffer: SourceBuffer) => new Promise((resolve) => { buffer.addEventListener('updateend', resolve, { once: true }); });

/** Returns undefined if the parts can't be played this way (e.g. a codec that MediaSource doesn't support) */
export async function createSequencePlayer({ video, parts, load }: { video: HTMLVideoElement, parts: SequencePart[], load: LoadPartStream }) {
  if (parts.length === 0) return undefined;
  // the first part's tracks decide the buffers; a later part with another codec switches with changeType
  const [firstVideo, firstAudio] = await Promise.all([load(parts[0]!, 'video'), load(parts[0]!, 'audio')]);
  if (firstVideo == null || !MediaSource.isTypeSupported(firstVideo.mime)) return undefined;
  if (firstAudio != null && !MediaSource.isTypeSupported(firstAudio.mime)) return undefined;

  const timing = getSequenceTiming(parts.map((part) => part.length));
  const duration = parts.reduce((sum, part) => sum + part.length, 0);
  const mediaSource = new MediaSource();
  const objectUrl = URL.createObjectURL(mediaSource);
  const buffers = new Map<'video' | 'audio', SourceBuffer>();
  const mimes = new Map<'video' | 'audio', string>();
  const buffered = new Set<number>();
  let queue = Promise.resolve();
  let destroyed = false;

  const element = video;
  element.src = objectUrl;
  await new Promise((resolve) => { mediaSource.addEventListener('sourceopen', resolve, { once: true }); });
  for (const [track, stream] of [['video', firstVideo], ['audio', firstAudio]] as const) {
    if (stream == null) continue;
    const buffer = mediaSource.addSourceBuffer(stream.mime);
    buffer.mode = 'segments';
    buffers.set(track, buffer);
    mimes.set(track, stream.mime);
  }
  mediaSource.duration = sequenceLead + duration;

  async function append(track: 'video' | 'audio', stream: PartStream, i: number) {
    const buffer = buffers.get(track);
    if (buffer == null || destroyed) return;
    // Each part is placed a hair early. If a part's last frame ended even a microsecond after the next part's first frame
    // (firstPts comes rounded from ffprobe), appending the earlier part after the later one (which happens after seeking)
    // would remove that first frame, and with it the next part's whole first group of pictures (seen: 1 s missing)
    const start = sequenceLead + timing.starts[i]! - 0.0001;
    // a part with another codec (e.g. HEVC after H.264). Only then: changeType makes the buffer wait for a new start, and was seen to drop the next group of pictures
    if (mimes.get(track) !== stream.mime) {
      buffer.changeType(stream.mime);
      mimes.set(track, stream.mime);
    }
    if (track === 'audio') {
      // audio usually runs a little past the part's end (encoder padding): cut it there, so it doesn't overwrite the next part's start
      buffer.appendWindowEnd = Infinity;
      buffer.appendWindowStart = start;
      buffer.appendWindowEnd = start + timing.lengths[i]!;
    }
    buffer.timestampOffset = start - stream.firstPts;
    buffer.appendBuffer(stream.data);
    await whenUpdated(buffer);
  }

  let target = 0;

  async function bufferAround() {
    if (destroyed) return;
    const t = target;
    // a dozen seconds ahead is plenty to play smoothly (each part is a quick remux), and keeps the remuxing from competing with playback
    const { toAdd, toRemove } = planBuffer(timing, { t, buffered, ahead: 12, behind: 3, keepAhead: 60, keepBehind: 20 });
    for (const i of toRemove) {
      // a little inside the part: removing the next part's first frame (it sits at this part's end, give or take rounding)
      // would remove that part's whole first group of pictures (seen: 1 s missing after seeking far and back)
      const start = sequenceLead + timing.starts[i]! - 0.001;
      for (const buffer of buffers.values()) {
        buffer.remove(start, start + timing.lengths[i]!);
        await whenUpdated(buffer); // eslint-disable-line no-await-in-loop
      }
      buffered.delete(i);
    }
    // load a few parts at once (each is an ffmpeg remux), append them in order, and stop as soon as the playhead has moved elsewhere
    const loads = new Map<number, Promise<[PartStream | undefined, PartStream | undefined]>>();
    const startLoad = (i: number) => {
      if (!loads.has(i)) loads.set(i, Promise.all([load(parts[i]!, 'video'), buffers.has('audio') ? load(parts[i]!, 'audio') : Promise.resolve(undefined)]));
    };
    for (const [n, i] of toAdd.entries()) {
      // (playing moves the target a little all the time; only a seek elsewhere makes this plan stale)
      if (destroyed || Math.abs(target - t) > 2) return;
      toAdd.slice(n, n + 2).forEach((j) => startLoad(j));
      const [videoStream, audioStream] = await loads.get(i)!; // eslint-disable-line no-await-in-loop
      if (videoStream != null) await append('video', videoStream, i); // eslint-disable-line no-await-in-loop
      if (audioStream != null) await append('audio', audioStream, i); // eslint-disable-line no-await-in-loop
      buffered.add(i);
    }
  }

  /** Makes sure the parts around output time `t` are in the buffers (one change at a time; the latest call wins) */
  function ensureBuffered(t: number) {
    target = t;
    queue = queue.then(async () => bufferAround()).catch((err: unknown) => console.error('Sequence player failed to buffer', err));
    return queue;
  }

  const getCurrentTime = () => Math.max(0, element.currentTime - sequenceLead);
  const onTimeUpdate = () => { ensureBuffered(getCurrentTime()); };
  element.addEventListener('timeupdate', onTimeUpdate);

  /** Seeks to output time `t` (shows the frame at t, e.g. the first frame of a part at its start) */
  function seek(t: number) {
    const clamped = Math.min(Math.max(0, t), duration);
    ensureBuffered(clamped);
    element.currentTime = sequenceLead + clamped;
  }

  function destroy() {
    destroyed = true;
    element.removeEventListener('timeupdate', onTimeUpdate);
    element.pause();
    element.removeAttribute('src');
    element.load();
    URL.revokeObjectURL(objectUrl);
  }

  seek(0);

  return {
    duration,
    timing,
    /** Output time (seconds) */
    getCurrentTime,
    seek,
    /** Index of the part at output time `t` */
    partAt: (t: number) => getPartIndexAt(timing, t),
    play: async () => element.play(),
    pause: () => element.pause(),
    /** Resolves when everything around `t` is buffered */
    ensureBuffered,
    /** What each track has buffered, in output time (for diagnostics and tests) */
    getBufferedRanges: () => Object.fromEntries([...buffers].map(([track, buffer]) => [track, Array.from({ length: buffer.buffered.length }, (_x, i) => [buffer.buffered.start(i) - sequenceLead, buffer.buffered.end(i) - sequenceLead])])),
    /** Indexes of the parts in the buffers */
    getBufferedParts: () => [...buffered].toSorted((a, b) => a - b),
    destroy,
  };
}

export type SequencePlayer = NonNullable<Awaited<ReturnType<typeof createSequencePlayer>>>;
