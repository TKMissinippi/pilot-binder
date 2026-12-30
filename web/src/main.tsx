import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { DocViewerHost } from './DocViewer';
import './theme.css';
import './styles.css';
import { startTouches } from './touch';

startTouches();
createRoot(document.getElementById('root')!).render(<StrictMode><App /><DocViewerHost /></StrictMode>);

// Lets the app be added to a phone's home screen. Only the app's own files are cached (see sw.js).
// Not on an outside signer's link: the signing address serves nothing but that page (no offline app to install).
if ('serviceWorker' in navigator && location.protocol === 'https:' && !location.pathname.startsWith('/outside-sign')) {
  window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(() => {}); });
}
