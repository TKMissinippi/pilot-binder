import { useEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import './scan.css';

/**
 * Shows the camera or crop screen over everything else on the page. It is put straight into <body> (on iPhone Safari a
 * fixed layer inside the scrolling page could end up under the tab bar), and the tab bar and beta banner are hidden
 * while it is open.
 */
export function FullScreen({ children }: { children: ReactNode }) {
  useEffect(() => {
    document.body.classList.add('pb-fullscreen');
    return () => document.body.classList.remove('pb-fullscreen');
  }, []);
  return createPortal(children, document.body);
}
