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

/** Slides an opened help text ("?") or More menu sideways so all of it is on the screen, wherever its button is. */
function keepOnScreen(e: Event) {
  const d = e.target as HTMLDetailsElement;
  if (!d.open || !d.matches?.('.help-q, .more-menu')) return;
  const pop = d.querySelector<HTMLElement>('.help-pop, .menu, .more-menu-list');
  if (!pop) return;
  pop.style.translate = '';
  pop.style.animation = 'none'; // measured where it ends up, not on its way there
  const r = pop.getBoundingClientRect();
  pop.style.animation = '';
  const zoom = Number(getComputedStyle(document.documentElement).zoom) || 1; // a big monitor shows the page larger (styles.css)
  const over = r.right - (window.innerWidth - 12);
  const by = r.left < 12 ? 12 - r.left : over > 0 ? -Math.min(over, r.left - 12) : 0;
  if (by) pop.style.translate = `${by / zoom}px 0`;
}

/** A press anywhere else, or Escape, closes an open More menu or help text. */
function closeOthers(inside: Node | null) {
  document.querySelectorAll<HTMLDetailsElement>('.help-q[open], .more-menu[open]').forEach((d) => { if (!inside || !d.contains(inside)) d.open = false; });
}

export function startTouches() {
  document.addEventListener('pointerdown', (e) => closeOthers(e.target as Node), { passive: true });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeOthers(null); });
  document.addEventListener('toggle', keepOnScreen, true); // toggle doesn't bubble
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
