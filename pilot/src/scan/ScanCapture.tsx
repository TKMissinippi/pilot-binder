import { useEffect, useState } from 'react';
import { Camera } from './Camera';
import { Crop } from './Crop';
import type { Page, Photo } from './image';

/**
 * The camera and the edge check, one page after another, as on the pilots' phone: take a photo (by itself with Auto
 * once the page holds still), check the corners, then the camera opens again for the next page. Done on the camera
 * ends it. Used by the admin site's Add record; the pages are made into one PDF by the caller (pagesToPdf).
 */
export function ScanCapture({ count, onPage, onClose, onUnavailable }: {
  count: number; onPage: (p: Page) => void; onClose: () => void; onUnavailable: (why: string) => void;
}) {
  const [photo, setPhoto] = useState<Photo | null>(null);

  // Escape steps back (crop to camera, camera closes) instead of reaching the dialog underneath and closing it.
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      if (photo) setPhoto(null); else onClose();
    };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, [photo, onClose]);

  if (photo) {
    return <Crop key={count} photo={photo} onCancel={() => setPhoto(null)} onDone={(pg) => { onPage(pg); setPhoto(null); }} />;
  }
  return <Camera count={count} onShot={setPhoto} onClose={onClose} onUnavailable={onUnavailable} />;
}
