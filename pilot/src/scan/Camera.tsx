import { useEffect, useRef, useState } from 'react';
import { photoFromVideo, type Photo } from './image';

/** Full-screen live camera with a shutter button. Calls onUnavailable when the browser gives no camera. */
export function Camera({ onShot, onClose, onUnavailable, count }: { onShot: (p: Photo) => void; onClose: () => void; onUnavailable: (why: string) => void; count: number }) {
  const video = useRef<HTMLVideoElement>(null);
  const [ready, setReady] = useState(false);
  const [flash, setFlash] = useState(false);
  const stream = useRef<MediaStream | null>(null);

  useEffect(() => {
    let live = true;
    if (!navigator.mediaDevices?.getUserMedia) { onUnavailable('This browser cannot open the camera here.'); return; }
    navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 3264 }, height: { ideal: 2448 } }, audio: false })
      .then(async (s) => {
        if (!live) { s.getTracks().forEach((t) => t.stop()); return; }
        stream.current = s;
        const v = video.current!;
        v.srcObject = s;
        await v.play().catch(() => {});
        setReady(true);
      })
      .catch((e: DOMException) => {
        onUnavailable(e?.name === 'NotAllowedError'
          ? 'Camera permission was not given. You can allow it in your phone settings, or use "Choose photos" instead.'
          : 'The camera could not be opened. Use "Choose photos" instead.');
      });
    return () => { live = false; stream.current?.getTracks().forEach((t) => t.stop()); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function shoot() {
    const v = video.current;
    if (!v || !v.videoWidth) return;
    setFlash(true); setTimeout(() => setFlash(false), 120);
    onShot(photoFromVideo(v));
  }

  return (
    <div className="camera" role="dialog" aria-label="Camera">
      <video ref={video} playsInline muted autoPlay />
      <div className="camera-guide" aria-hidden="true" />
      {flash && <div className="camera-flash" />}
      <div className="camera-bar">
        <button className="btn ghost" onClick={onClose}>{count ? 'Done' : 'Cancel'}</button>
        <button className="shutter" onClick={shoot} disabled={!ready} aria-label="Take photo"><span /></button>
        <span className="camera-count">{count ? `${count} page${count === 1 ? '' : 's'}` : ''}</span>
      </div>
      {!ready && <div className="camera-msg">Opening camera…</div>}
      <p className="camera-tip">Lay the page on a dark surface and fit it inside the frame.</p>
    </div>
  );
}
