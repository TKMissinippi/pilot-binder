// "Put it on your phone": works out which phone, tablet or computer and which browser this is, and the taps that add the
// app to its home screen there. Shared by the admin app (/) and the pilots' phone app (/pilot/).
//
// Android (Chrome, Edge, Samsung Internet) and desktop Chrome/Edge can install from a button of ours: the browser hands
// the page a `beforeinstallprompt` event, and calling its prompt() opens the browser's own Install window. iPhone and
// iPad have no such thing: the person must tap Share, then Add to Home Screen, so the guide points at where that is.
import { useSyncExternalStore } from 'react';

export type Device = 'iphone' | 'ipad' | 'android' | 'desktop';
export type Browser = 'safari' | 'chrome' | 'edge' | 'firefox' | 'samsung' | 'in-app' | 'other';
/** Where on the screen the first tap is, for the arrow. */
export type Point = 'bottom-center' | 'bottom-right' | 'top-right';
export type Icon = 'share' | 'add' | 'dots-v' | 'dots-h' | 'lines' | 'install' | 'home' | 'open';
export type Step = { icon: Icon; text: string; hint?: string };
export type Guide = { device: Device; browser: Browser; steps: Step[]; point?: Point; note?: string; cannot?: boolean };

type Env = { ua: string; platform?: string; maxTouchPoints?: number };

export function detect({ ua, platform = '', maxTouchPoints = 0 }: Env): { device: Device; browser: Browser; version: number } {
  const ipad = /iPad/.test(ua) || (platform === 'MacIntel' && maxTouchPoints > 1); // an iPad says it is a Mac
  const iphone = /iPhone|iPod/.test(ua);
  const inApp = /FBAN|FBAV|FB_IAB|Instagram|Line\/|MicroMessenger|LinkedInApp|GSA\/|; wv\)/.test(ua);
  if (ipad || iphone) {
    const browser: Browser = inApp ? 'in-app' : /CriOS/.test(ua) ? 'chrome' : /EdgiOS/.test(ua) ? 'edge' : /FxiOS/.test(ua) ? 'firefox' : 'safari';
    // Safari keeps the iOS number in "OS 18_6" frozen from iOS 26 on: "Version/26.0" is the one that still counts.
    return { device: ipad ? 'ipad' : 'iphone', browser, version: Number(/Version\/(\d+)/.exec(ua)?.[1] ?? 0) };
  }
  if (/Android/.test(ua)) {
    const browser: Browser = inApp ? 'in-app' : /SamsungBrowser/.test(ua) ? 'samsung' : /Firefox/.test(ua) ? 'firefox' : /EdgA/.test(ua) ? 'edge' : /Chrome/.test(ua) ? 'chrome' : 'other';
    return { device: 'android', browser, version: 0 };
  }
  const browser: Browser = /Edg\//.test(ua) ? 'edge' : /Firefox/.test(ua) ? 'firefox' : /Chrome|Chromium/.test(ua) ? 'chrome' : /Safari/.test(ua) ? 'safari' : 'other';
  return { device: 'desktop', browser, version: Number(/Version\/(\d+)/.exec(ua)?.[1] ?? 0) };
}

/** The taps for this device and browser. `app` is the name the icon gets ("My Binder", "PTR"). */
export function guideFor(env: Env, app: string): Guide {
  const { device, browser, version } = detect(env);
  const done: Step = { icon: 'home', text: `Open ${app} from your Home Screen from now on.` };
  const add: Step = { icon: 'add', text: 'Scroll down the list and tap Add to Home Screen.', hint: 'Not in the list? Tap Edit Actions (or More) at the bottom of the list to find it.' };
  const confirm: Step = { icon: 'install', text: 'Tap Add at the top right.' };

  if (device === 'iphone' || device === 'ipad') {
    if (browser === 'in-app') {
      return { device, browser, steps: [
        { icon: 'open', text: 'This page is open inside another app. Open it in Safari first.', hint: 'Look for a compass, ⋯ or "Open in Safari" on the screen.' },
        { icon: 'share', text: 'In Safari, tap Share.' }, add, confirm, done,
      ] };
    }
    if (browser !== 'safari') {
      const name = browser === 'chrome' ? 'Chrome' : browser === 'edge' ? 'Edge' : 'Firefox';
      return { device, browser, steps: [
        { icon: 'share', text: browser === 'chrome' ? 'Tap Share at the right end of the address bar.' : `Open the ${name} menu and tap Share.` },
        add, confirm, done,
      ], note: `If ${name} does not offer Add to Home Screen, open this page in Safari and do the same there.` };
    }
    const note = 'No Add to Home Screen anywhere? You may have opened the link inside your mail app. Open this page in Safari itself.';
    if (device === 'ipad') {
      return { device, browser, point: 'top-right', note, steps: [
        { icon: 'share', text: 'Tap Share at the top of the screen, right of the address bar.' }, add, confirm, done,
      ] };
    }
    // iPhone, iOS 26 and later: Share moved behind the ⋯ button at the bottom right (unless the bar is set to show it).
    if (version >= 26) {
      return { device, browser, point: 'bottom-right', note, steps: [
        { icon: 'dots-h', text: 'Tap ⋯ at the bottom right of the screen, then tap Share.', hint: 'If the Share button (a square with an arrow) is already on the bar, tap that instead.' },
        add, confirm, done,
      ] };
    }
    return { device, browser, point: 'bottom-center', note, steps: [
      { icon: 'share', text: 'Tap Share in the middle of the bar at the bottom of the screen.', hint: 'No bar? Scroll up a little, or tap the top of the screen, and it comes back.' },
      add, confirm, done,
    ] };
  }

  if (device === 'android') {
    const open: Step = { icon: 'home', text: `Open ${app} from your home screen from now on.` };
    if (browser === 'in-app') {
      return { device, browser, steps: [
        { icon: 'open', text: 'This page is open inside another app. Open it in Chrome first.', hint: 'Tap ⋮ and choose "Open in Chrome" or "Open in browser".' },
        { icon: 'dots-v', text: 'In Chrome, tap ⋮ next to the address bar.' },
        { icon: 'add', text: 'Tap Add to Home screen.' }, { icon: 'install', text: 'Tap Install.' }, open,
      ] };
    }
    if (browser === 'samsung') {
      return { device, browser, point: 'bottom-right', steps: [
        { icon: 'lines', text: 'Tap the three lines at the bottom right of the screen.' },
        { icon: 'add', text: 'Tap Add to (or Add page to), then Home screen.' }, { icon: 'install', text: 'Tap Add.' }, open,
      ] };
    }
    if (browser === 'firefox') {
      return { device, browser, steps: [
        { icon: 'dots-v', text: 'Tap ⋮ next to the address bar.' },
        { icon: 'add', text: 'Tap Add app to Home screen.', hint: 'It may be under More.' }, { icon: 'install', text: 'Tap Add.' }, open,
      ] };
    }
    return { device, browser, point: 'top-right', steps: [
      { icon: 'dots-v', text: 'Tap ⋮ at the top right, next to the address bar.', hint: 'If your address bar is at the bottom, ⋮ is down there beside it.' },
      { icon: 'add', text: 'Tap Add to Home screen.', hint: 'On some phones it says Install app.' },
      { icon: 'install', text: 'Tap Install.' }, open,
    ] };
  }

  const open: Step = { icon: 'home', text: `${app} then opens in its own window, with its own icon on this computer.` };
  if (browser === 'chrome' || browser === 'edge') {
    return { device, browser, point: 'top-right', steps: [
      { icon: 'install', text: 'Click the install icon at the right end of the address bar (a screen with a down arrow).' },
      { icon: 'dots-v', text: browser === 'edge' ? 'Not there? Click … at the top right, then Apps, then Install this site as an app.' : 'Not there? Click ⋮ at the top right, then Cast, save and share, then Install page as app.' },
      { icon: 'add', text: 'Click Install.' }, open,
    ] };
  }
  if (browser === 'safari') {
    return { device, browser, steps: [
      { icon: 'share', text: 'Click File in the menu bar at the top of the screen (or the Share button in the toolbar).' },
      { icon: 'add', text: 'Click Add to Dock.' }, { icon: 'install', text: 'Click Add.' },
      { icon: 'home', text: `${app} then opens from your Dock, in its own window.` },
    ] };
  }
  return { device, browser, cannot: true, steps: [
    { icon: 'open', text: `This browser cannot install apps. ${app} works fine in it as a normal page: add a bookmark to find it again.` },
    { icon: 'install', text: 'To have it as an app with its own icon, open this page in Chrome or Edge instead.' },
  ] };
}

export const isStandalone = () => matchMedia('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone === true;

// ---------- The browser's own Install window (Android, desktop Chrome and Edge) ----------
type PromptEvent = Event & { prompt: () => Promise<unknown>; userChoice?: Promise<{ outcome: 'accepted' | 'dismissed' }> };
type State = { canPrompt: boolean; installed: boolean };
let offer: PromptEvent | null = null;
let state: State = { canPrompt: false, installed: false };
const subs = new Set<() => void>();
const set = (s: Partial<State>) => { state = { ...state, ...s }; subs.forEach((f) => f()); };

// Listening starts as soon as this file loads: the browser sends the event once, often before the page has drawn.
if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // our own button asks, not Chrome's small bar at the bottom
    offer = e as PromptEvent;
    set({ canPrompt: true });
  });
  window.addEventListener('appinstalled', () => { offer = null; set({ canPrompt: false, installed: true }); });
}

/** Opens the browser's Install window. Resolves true when the person chose Install. */
export async function promptInstall(): Promise<boolean> {
  const e = offer;
  if (!e) return false;
  offer = null; // the browser lets each offer be used once
  set({ canPrompt: false });
  try {
    await e.prompt();
    const choice = await e.userChoice;
    if (choice?.outcome === 'accepted') { set({ installed: true }); return true; }
  } catch { /* closed, or not allowed right now: the written steps are still on screen */ }
  return false;
}

/** Whether the browser offers its Install window right now, and whether the app has just been installed. */
export function useInstall(): State {
  return useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => state, () => state);
}

// One switch for both apps: once someone closes the card it stays closed in this browser. (The key is the phone
// app's old "Got it" key, so people who closed the earlier iPhone tip are not asked again.)
const HIDE_KEY = 'pb.pilot.installTip';
export const installHidden = () => { try { return localStorage.getItem(HIDE_KEY) === 'hidden'; } catch { return false; } };
export const hideInstall = () => { try { localStorage.setItem(HIDE_KEY, 'hidden'); } catch { /* private mode */ } };
