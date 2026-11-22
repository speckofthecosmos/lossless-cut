import { useCallback, useEffect, useRef, useState } from 'react';

import { renderThumbnail } from '../ffmpeg';
import { createTaskQueue } from '../util/taskQueue';
import { isExecaError } from '../util';

// Shown at about half this size, so it is sharp on high-DPI screens
const thumbnailHeight = 56;

// Thumbnails are only for recognizing a file, so don't hog the CPU
const runQueued = createTaskQueue(2);

export default ({ paths, enabled }: { paths: string[], enabled: boolean }) => {
  const [urls, setUrls] = useState<Map<string, string>>(new Map());
  const abortControllersRef = useRef(new Map<string, AbortController>()); // queued or running
  const finishedRef = useRef(new Map<string, string | undefined>()); // url, or undefined if the file has no picture

  const forget = useCallback((path: string) => {
    abortControllersRef.current.get(path)?.abort();
    abortControllersRef.current.delete(path);
    const url = finishedRef.current.get(path);
    if (url != null) URL.revokeObjectURL(url);
    finishedRef.current.delete(path);
  }, []);

  // Called when a row scrolls into view
  const requestThumbnail = useCallback((path: string) => {
    if (abortControllersRef.current.has(path) || finishedRef.current.has(path)) return;
    const abortController = new AbortController();
    abortControllersRef.current.set(path, abortController);

    (async () => {
      let url: string | undefined;
      try {
        url = await runQueued(() => renderThumbnail(path, 0, abortController.signal, thumbnailHeight), abortController.signal);
      } catch (err) {
        if ((err as Error).name === 'AbortError' || (isExecaError(err) && err.isCanceled)) return;
        // Audio-only or unreadable file: keep the file icon
      }
      if (abortController.signal.aborted) { // because the bridge is async
        if (url != null) URL.revokeObjectURL(url);
        return;
      }
      abortControllersRef.current.delete(path);
      finishedRef.current.set(path, url);
      if (url != null) setUrls((old) => new Map(old).set(path, url));
    })();
  }, []);

  // Called when a row scrolls out of view: stop if not done, so scrolling fast through hundreds of rows doesn't queue them all
  const cancelThumbnail = useCallback((path: string) => {
    abortControllersRef.current.get(path)?.abort();
    abortControllersRef.current.delete(path);
  }, []);

  // Forget files that were removed from the list
  useEffect(() => {
    const known = new Set(paths);
    const removed = [...abortControllersRef.current.keys(), ...finishedRef.current.keys()].filter((path) => !known.has(path));
    if (removed.length === 0) return;
    removed.forEach((path) => forget(path));
    setUrls((old) => {
      const newUrls = new Map(old);
      removed.forEach((path) => newUrls.delete(path));
      return newUrls;
    });
  }, [paths, forget]);

  useEffect(() => {
    const abortControllers2 = abortControllersRef.current;
    const finished2 = finishedRef.current;
    return () => {
      abortControllers2.forEach((a) => a.abort());
      abortControllers2.clear();
      finished2.forEach((url) => url != null && URL.revokeObjectURL(url));
      finished2.clear();
    };
  }, []);

  return { urls: enabled ? urls : undefined, requestThumbnail, cancelThumbnail };
};
