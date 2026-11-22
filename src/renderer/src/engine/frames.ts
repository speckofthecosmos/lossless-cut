// Pictures of clips for a filmstrip and for skimming, decoded by the browser (hardware decoding) in hidden <video> elements.
// Measured (2026-11-22): a frame of an already opened clip in 1-2 ms; 8 evenly spaced frames of each of 300 small clips in 2.6 s with 4 elements
// (ffmpeg with the tile filter: 1.9 s with 4 processes; use that for files the browser can't decode). No UI: returns ImageBitmaps.

// The app gives `toUrl` (a file path to a URL the page may load), so that this works in any shell
function createLane(toUrl: (path: string) => string) {
  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'auto';
  let src: string | undefined;
  let queue = Promise.resolve();

  async function open(path: string) {
    const url = toUrl(path);
    if (src === url) return;
    src = url;
    video.src = url;
    await new Promise((resolve, reject) => {
      video.addEventListener('loadeddata', resolve, { once: true });
      video.addEventListener('error', () => reject(new Error(`Cannot decode ${path}`)), { once: true });
    });
  }

  async function frameAt(path: string, t: number, height: number) {
    await open(path);
    video.currentTime = Math.min(Math.max(0, t), Math.max(0, video.duration - 0.001));
    await new Promise((resolve) => { video.addEventListener('seeked', resolve, { once: true }); });
    const width = Math.round((video.videoWidth / video.videoHeight) * height) || height;
    return createImageBitmap(video, { resizeWidth: width, resizeHeight: height, resizeQuality: 'medium' });
  }

  // one request at a time per element
  const run = async <T>(task: () => Promise<T>) => {
    const result = queue.then(task);
    queue = result.then(() => undefined).catch(() => undefined);
    return result;
  };

  return { frameAt: async (path: string, t: number, height: number) => run(async () => frameAt(path, t, height)) };
}

/** A pool of hidden decoders. `frameAt` is for skimming (reuses the element that has the file open), `filmstrip` for N evenly spaced frames */
export function createFrameSource({ toUrl, lanes = 4 }: { toUrl: (path: string) => string, lanes?: number }) {
  const pool = Array.from({ length: lanes }, () => createLane(toUrl));
  const laneByPath = new Map<string, ReturnType<typeof createLane>>();
  let next = 0;
  const laneFor = (path: string) => {
    let lane = laneByPath.get(path);
    if (lane == null) {
      lane = pool[next % pool.length]!;
      next += 1;
      laneByPath.set(path, lane);
    }
    return lane;
  };

  return {
    /** The frame at `t` seconds of the file, `height` px high */
    frameAt: async (path: string, t: number, height = 90) => laneFor(path).frameAt(path, t, height),
    /** `count` evenly spaced frames of [start, end) of the file (the middle of each slice) */
    filmstrip: async (path: string, { start, end, count, height = 56 }: { start: number, end: number, count: number, height?: number }) => {
      const lane = laneFor(path);
      const frames: ImageBitmap[] = [];
      for (let k = 0; k < count; k += 1) frames.push(await lane.frameAt(path, start + ((k + 0.5) * (end - start)) / count, height)); // eslint-disable-line no-await-in-loop
      return frames;
    },
  };
}
