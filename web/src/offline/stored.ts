// Is the app itself stored on this device, so it opens with no signal? The service worker (public/sw.js) stores
// every file of a build when it installs and then leaves a mark in that build's cache. Saved forms are no use on
// an iPad that cannot open the app, so Offline forms checks this and says so, instead of finding out in a hangar.

/** True once a worker is in charge and a complete stored build holds the files this very page was built from. */
async function storedNow(): Promise<boolean> {
  if (typeof caches === 'undefined' || !('serviceWorker' in navigator)) return false;
  try {
    const reg = await navigator.serviceWorker.getRegistration('/');
    if (!reg?.active) return false;
    const mine = [...document.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')].map((s) => new URL(s.src).pathname);
    for (const k of await caches.keys()) {
      if (!k.startsWith('pb-shell-')) continue;
      const c = await caches.open(k);
      if (!(await c.match('/__pb-stored')) || !(await c.match('/'))) continue;
      if ((await Promise.all(mine.map((u) => c.match(u)))).every(Boolean)) return true;
    }
  } catch { /* storage refused (private browsing): not stored */ }
  return false;
}

/** Checks now, and keeps checking for up to `waitMs` while the worker is still storing the files. */
export async function appStored(waitMs = 0): Promise<boolean> {
  const until = Date.now() + waitMs;
  for (;;) {
    if (await storedNow()) return true;
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, 500));
  }
}
