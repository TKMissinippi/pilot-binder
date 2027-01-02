// When this person last did something in PTR: a tap, a key, typing or dictating, scrolling. The idle sign-out in the
// browser runs on it (App.tsx), and it tells the server which requests are a person's and which the page made by
// itself (api.ts), so a page left open with nobody at it signs out on the server too. Typing in a long form counts:
// the next request the page makes on its own, at most a minute later, passes it on.
let last = Date.now();   // opening the page is doing something
let passedOn = 0;        // the time of the last activity the server has been told about

if (typeof window !== 'undefined') {
  const bump = () => { last = Date.now(); };
  for (const e of ['pointerdown', 'keydown', 'input', 'wheel', 'touchstart', 'scroll']) window.addEventListener(e, bump, { passive: true, capture: true });
}

export const lastActivity = () => last;
/** Whether the person has done something since the server last heard from them. Otherwise the page is asking by itself. */
export const newActivity = () => last > passedOn;
/** A request that counted as theirs was answered: `at` is lastActivity() when it was sent. */
export const activityPassedOn = (at: number) => { passedOn = Math.max(passedOn, at); };
