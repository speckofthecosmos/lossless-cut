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

    // drift correction state: 0 = playing at the clock's rate, otherwise the direction we're catching up in
    let correcting = 0;
    const setRate = (rate: number) => { if (video.playbackRate !== rate) video.playbackRate = rate; };
    const follow = () => {
      if (player == null) return;
      if (video.volume !== master.volume) video.volume = master.volume;
      if (master.paused) {
        correcting = 0;
        setRate(master.playbackRate);
        player.pause();
        player.seek(master.currentTime);
        return;
      }
      // While playing, follow the clock by playing a little faster or slower for a moment, not by seeking (a seek stalls this
      // player for longer than the drift it corrects, so it jumped every quarter second) and not by changing the rate all the time
      // (every rate change makes Chromium skip a frame). Only a large difference (a stall) is corrected by seeking.
      const drift = master.currentTime - player.getCurrentTime();
      if (Math.abs(drift) > 1) {
        correcting = 0;
        setRate(master.playbackRate);
        player.seek(master.currentTime);
      } else if (correcting === 0 && Math.abs(drift) > 0.1) {
        correcting = Math.sign(drift);
        setRate(master.playbackRate * (1 + correcting * 0.05));
      } else if (correcting !== 0 && (Math.abs(drift) < 0.02 || Math.sign(drift) !== correcting)) {
        correcting = 0;
        setRate(master.playbackRate);
      }
      if (video.paused) player.play().catch(() => undefined);
    };
    // a seek on the clock is always followed by a seek here
    const onSeeking = () => player?.seek(master.currentTime);
    master.addEventListener('seeking', onSeeking);
    const events = ['seeked', 'play', 'pause', 'ratechange', 'volumechange'] as const;
    events.forEach((event) => master.addEventListener(event, follow));
    const interval = setInterval(() => { if (!master.paused) follow(); }, 250);

    const start = async () => {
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
      // reachable from the page for diagnostics and the end-to-end tests
      Object.assign(video, { sequencePlayer: created });
      follow();
    };
    // The decoder can fail now and then (seen once in three runs: VideoToolbox -12909 after a part was put back in front of the
    // next one, when seeking back). The element is then dead, so start over where the clock is, a few times at most.
    let restarts = 0;
    const onError = () => {
      if (video.error == null || player == null) return; // (not ours, e.g. while starting over)
      console.warn('Sequence player decode error, restarting', video.error?.message);
      player?.destroy();
      player = undefined;
      restarts += 1;
      if (restarts > 3) {
        onUnsupported();
        return;
      }
      start().catch((err: unknown) => console.error('Sequence player failed', err));
    };
    video.addEventListener('error', onError);
    start().catch((err: unknown) => {
      console.error('Sequence player failed', err);
      onUnsupported();
    });

    return () => {
      destroyed = true;
      clearInterval(interval);
      events.forEach((event) => master.removeEventListener(event, follow));
      master.removeEventListener('seeking', onSeeking);
      video.removeEventListener('error', onError);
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
