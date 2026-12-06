// Phone notifications (Web Push). Works on Android in Chrome/Edge/Firefox, and on iPhone (iOS 16.4+) once the
// app has been added to the Home Screen. The server holds the keys and sends the reminders.
import { api } from './api';

export const isIos = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isStandalone = () => matchMedia('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone === true;

export type PushState = 'on' | 'off' | 'blocked' | 'needs-install' | 'unsupported' | 'not-configured';

const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

export async function pushState(): Promise<PushState> {
  if (isIos() && !isStandalone()) return 'needs-install';
  if (!supported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  const reg = await navigator.serviceWorker.getRegistration('/pilot/');
  const sub = await reg?.pushManager.getSubscription();
  return sub && Notification.permission === 'granted' ? 'on' : 'off';
}

function keyBytes(b64url: string) {
  const pad = '='.repeat((4 - (b64url.length % 4)) % 4);
  const raw = atob((b64url + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

export async function enablePush(): Promise<PushState> {
  const st = await pushState();
  if (st === 'needs-install' || st === 'unsupported' || st === 'blocked') return st;
  const { publicKey } = await api.get<{ publicKey: string | null }>('/my/push/key');
  if (!publicKey) return 'not-configured';
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') return perm === 'denied' ? 'blocked' : 'off';
  await register(publicKey);
  return 'on';
}

const sameKey = (a: ArrayBuffer | null | undefined, b: Uint8Array) => {
  if (!a || a.byteLength !== b.length) return false;
  const x = new Uint8Array(a);
  return x.every((v, i) => v === b[i]);
};

/** Makes sure this phone's subscription uses the server's current key, then tells the server about it. */
async function register(publicKey: string) {
  const key = keyBytes(publicKey);
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  // A subscription made for an older server key can never be delivered to: the push service refuses it.
  if (sub && !sameKey(sub.options?.applicationServerKey, key)) { await sub.unsubscribe().catch(() => {}); sub = null; }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const j = sub.toJSON();
  await api.post('/my/push', { endpoint: j.endpoint, keys: j.keys });
}

/**
 * Run each time the app opens. The phone keeps its subscription even when the server forgets it (a demo reset, a
 * new server key, someone else signing in on this phone, repeated delivery failures), and then the switch said "On"
 * while no reminder could reach the phone until notifications were switched off and on again. This puts it back.
 * Quiet: never asks for permission and never shows an error.
 */
export async function syncPush(): Promise<void> {
  try {
    if (!supported() || Notification.permission !== 'granted') return;
    const reg = await navigator.serviceWorker.getRegistration('/pilot/');
    if (!(await reg?.pushManager.getSubscription())) return;
    const { publicKey } = await api.get<{ publicKey: string | null }>('/my/push/key');
    if (publicKey) await register(publicKey);
  } catch { /* offline or not signed in: the next open tries again */ }
}

export async function disablePush(): Promise<PushState> {
  const reg = await navigator.serviceWorker.getRegistration('/pilot/');
  const sub = await reg?.pushManager.getSubscription();
  if (sub) {
    await api.del('/my/push', { endpoint: sub.endpoint }).catch(() => {});
    await sub.unsubscribe().catch(() => {});
  }
  return 'off';
}

export const PUSH_TEXT: Record<PushState, string> = {
  on: 'On for this phone. You will get reminders before anything expires.',
  off: 'Off for this phone.',
  blocked: 'Notifications are blocked for this app in your phone settings. Allow them there, then come back.',
  'needs-install': 'On iPhone, first add this app to your Home Screen (Share, then "Add to Home Screen"), open it from there, then turn notifications on.',
  unsupported: 'This browser cannot show notifications. Use Chrome on Android, or Safari on iPhone after adding the app to your Home Screen.',
  'not-configured': 'Phone notifications are not set up on the server yet. You will still see reminders here and by email.',
};
