// What the small touches in touch.css need from the page: where something was pressed, and whether PTR is talking to
// the server. Shared by the office app and the phone app.
let waiting = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

/** Runs a request, showing the moving light at the top of the screen when it takes more than a moment. */
export async function busy<T>(run: () => Promise<T>): Promise<T> {
  if (++waiting === 1 && typeof document !== 'undefined') timer = setTimeout(() => { document.documentElement.dataset.busy = ''; }, 250);
  try { return await run(); } finally {
    if (--waiting === 0 && typeof document !== 'undefined') { clearTimeout(timer); delete document.documentElement.dataset.busy; }
  }
}

export function startTouches() {
  document.addEventListener('pointerdown', (e) => {
    const el = (e.target as Element | null)?.closest?.<HTMLElement>('button, a, [role=button]');
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return;
    el.style.setProperty('--px', `${Math.round(((e.clientX - r.left) / r.width) * 100)}%`);
    el.style.setProperty('--py', `${Math.round(((e.clientY - r.top) / r.height) * 100)}%`);
  }, { passive: true });
  // Safari on iPhone and iPad shows :active only on pages that listen for touches.
  document.addEventListener('touchstart', () => {}, { passive: true });
}
