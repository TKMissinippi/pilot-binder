import { describe, expect, it } from 'vitest';
import { detect, guideFor } from '../../web/src/install/install';

const UA = {
  iphone18: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1',
  iphone26: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1',
  iphoneChrome: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0.0.0 Mobile/15E148 Safari/604.1',
  iphoneFacebook: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/500.0]',
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15',
  pixel: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
  samsung: 'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36',
  androidFirefox: 'Mozilla/5.0 (Android 14; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0',
  androidWebview: 'Mozilla/5.0 (Linux; Android 14; Pixel 7; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0.0.0 Mobile Safari/537.36',
  winChrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  winEdge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0',
  winFirefox: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0',
};
const first = (ua: string, extra = {}) => { const g = guideFor({ ua, ...extra }, 'My Binder'); return { ...g, first: g.steps[0].text }; };

describe('which device and browser', () => {
  it('tells the phones, tablets and computers apart', () => {
    expect(detect({ ua: UA.iphone18 })).toMatchObject({ device: 'iphone', browser: 'safari', version: 18 });
    expect(detect({ ua: UA.iphone26 })).toMatchObject({ device: 'iphone', browser: 'safari', version: 26 });
    expect(detect({ ua: UA.iphoneChrome })).toMatchObject({ device: 'iphone', browser: 'chrome' });
    expect(detect({ ua: UA.iphoneFacebook })).toMatchObject({ device: 'iphone', browser: 'in-app' });
    expect(detect({ ua: UA.pixel })).toMatchObject({ device: 'android', browser: 'chrome' });
    expect(detect({ ua: UA.samsung })).toMatchObject({ device: 'android', browser: 'samsung' });
    expect(detect({ ua: UA.androidFirefox })).toMatchObject({ device: 'android', browser: 'firefox' });
    expect(detect({ ua: UA.androidWebview })).toMatchObject({ device: 'android', browser: 'in-app' });
    expect(detect({ ua: UA.winChrome })).toMatchObject({ device: 'desktop', browser: 'chrome' });
    expect(detect({ ua: UA.winEdge })).toMatchObject({ device: 'desktop', browser: 'edge' });
    expect(detect({ ua: UA.winFirefox })).toMatchObject({ device: 'desktop', browser: 'firefox' });
  });
  it('knows an iPad although it says it is a Mac, and a real Mac from an iPad', () => {
    expect(detect({ ua: UA.mac, platform: 'MacIntel', maxTouchPoints: 5 })).toMatchObject({ device: 'ipad', browser: 'safari' });
    expect(detect({ ua: UA.mac, platform: 'MacIntel', maxTouchPoints: 0 })).toMatchObject({ device: 'desktop', browser: 'safari' });
  });
});

describe('the steps and where the arrow points', () => {
  it('iPhone Safari: Share in the middle of the bottom bar; from iOS 26 behind ⋯ at the bottom right', () => {
    expect(first(UA.iphone18)).toMatchObject({ point: 'bottom-center', first: expect.stringContaining('Share in the middle') });
    expect(first(UA.iphone26)).toMatchObject({ point: 'bottom-right', first: expect.stringContaining('⋯ at the bottom right') });
  });
  it('iPad Safari: Share at the top right', () => {
    expect(first(UA.mac, { platform: 'MacIntel', maxTouchPoints: 5 })).toMatchObject({ point: 'top-right' });
  });
  it('every iPhone and iPad route goes through Add to Home Screen', () => {
    for (const ua of [UA.iphone18, UA.iphone26, UA.iphoneChrome, UA.iphoneFacebook]) expect(guideFor({ ua }, 'My Binder').steps.some((s) => s.text.includes('Add to Home Screen'))).toBe(true);
  });
  it('Android: ⋮ at the top right in Chrome, three lines at the bottom right in Samsung Internet', () => {
    expect(first(UA.pixel)).toMatchObject({ point: 'top-right', first: expect.stringContaining('⋮') });
    expect(first(UA.samsung)).toMatchObject({ point: 'bottom-right', first: expect.stringContaining('three lines') });
    expect(first(UA.androidFirefox).point).toBeUndefined();
  });
  it('inside another app: open it in the real browser first, and no arrow', () => {
    expect(first(UA.iphoneFacebook)).toMatchObject({ first: expect.stringContaining('Safari') });
    expect(first(UA.androidWebview)).toMatchObject({ first: expect.stringContaining('Chrome') });
    expect(first(UA.iphoneFacebook).point).toBeUndefined();
  });
  it('computers: Chrome and Edge install, Firefox is told it cannot', () => {
    expect(first(UA.winChrome)).toMatchObject({ point: 'top-right' });
    expect(guideFor({ ua: UA.winEdge }, 'PTR').steps[1].text).toContain('Install this site as an app');
    expect(first(UA.winFirefox).cannot).toBe(true);
    expect(first(UA.mac).steps.some((s) => s.text.includes('Add to Dock'))).toBe(true);
  });
});
