import type { CSSProperties, RefObject } from 'react';
import { memo, useEffect, useRef } from 'react';

import { createSequencePlayer } from './engine/sequencePlayer';
import type { LoadPartStream, SequencePart, SequencePlayer } from './engine/sequencePlayer';

const { ffmpeg: { readSequencePartStream } } = window.require('@electron/remote').require('./index.js');

// a few recently used part streams, so that seeking back and forth doesn't remux them again
const cache = new Map<string, ReturnType<LoadPartStream>>();
const loadPartStream: LoadPartStream = async (part, track) => {
  const key = JSON.stringify([part.path, part.outpoint, track]);
  let promise = cache.get(key);
  if (promise == null) {
    promise = (async () => {
      const stream: { data: Uint8Array, firstPts: number, mime: string } | undefined = await readSequencePartStream({ path: part.path, track, outpoint: part.outpoint });
      return stream != null ? { ...stream, data: new Uint8Array(stream.data) } : undefined;
    })();
    cache.set(key, promise);
    if (cache.size > 40) cache.delete(cache.keys().next().value!);
  }
  return promise;
};

/**
Plays a group of files (e.g. the whole list) at full quality, following the main player's clock (`masterVideoRef`, a silent stand-in file
of the group's length, like the FFmpeg-assisted preview). `onUnsupported` is called if the parts can't be played this way.
*/
function SequencePlayerView({ parts, masterVideoRef, baseVideoStyle, onUnsupported }: {
  parts: SequencePart[],
  masterVideoRef: RefObject<HTMLVideoElement | null>,
  baseVideoStyle: CSSProperties,
  onUnsupported: () => void,
}) {
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const video = videoRef.current;
    const master = masterVideoRef.current;
    if (video == null || master == null) return undefined;
    let player: SequencePlayer | undefined;
    let destroyed = false;

    const follow = () => {
      if (player == null) return;
      video.volume = master.volume;
      video.playbackRate = master.playbackRate;
      if (master.paused) {
        player.pause();
        player.seek(master.currentTime);
      } else {
        // correct drift while playing
        if (Math.abs(player.getCurrentTime() - master.currentTime) > 0.15) player.seek(master.currentTime);
        if (video.paused) player.play().catch(() => undefined);
      }
    };
    const events = ['seeking', 'seeked', 'play', 'pause', 'ratechange', 'volumechange'] as const;
    events.forEach((event) => master.addEventListener(event, follow));
    const interval = setInterval(() => { if (!master.paused) follow(); }, 250);

    (async () => {
      const created = await createSequencePlayer({ video, parts, load: loadPartStream });
      if (destroyed) {
        created?.destroy();
        return;
      }
      if (created == null) {
        onUnsupported();
        return;
      }
      player = created;
      follow();
    })().catch((err: unknown) => {
      console.error('Sequence player failed', err);
      onUnsupported();
    });

    return () => {
      destroyed = true;
      clearInterval(interval);
      events.forEach((event) => master.removeEventListener(event, follow));
      player?.destroy();
    };
  }, [masterVideoRef, onUnsupported, parts]);

  return (
    <div style={{ width: '100%', height: '100%', left: 0, right: 0, top: 0, bottom: 0, position: 'absolute', overflow: 'hidden', background: 'black', pointerEvents: 'none' }}>
      {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
      <video data-sequence-player style={{ ...baseVideoStyle, position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, display: 'block' }} ref={videoRef} playsInline tabIndex={-1} />
    </div>
  );
}

export default memo(SequencePlayerView);
