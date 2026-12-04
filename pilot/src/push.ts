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
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
  const j = sub.toJSON();
  await api.post('/my/push', { endpoint: j.endpoint, keys: j.keys });
  return 'on';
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
