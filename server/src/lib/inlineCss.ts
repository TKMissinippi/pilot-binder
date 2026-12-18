import crypto from 'node:crypto';

// The few <style> blocks in pages the server writes itself. The Content-Security-Policy allows exactly these by
// their SHA-256 (app.ts), and no other <style> element (IT security review, Dec 2026). Change one here and its
// hash follows.

/** The page at the outside-signing address that is not a signing link (app.ts). */
export const SIGN_DOOR_CSS = 'body{font:16px/1.5 system-ui,sans-serif;max-width:32em;margin:15vh auto;padding:0 1em;color:#1f2a37}';

/** The beta's red banner, put into the apps' pages (demo/beta.ts). */
export const BETA_BANNER_CSS = '@media (max-width:600px){.pb-beta-long{display:none}}';

/** The beta's own pages: access code, help, reset (demo/beta.ts). */
export const BETA_PAGE_CSS = `
body{margin:0;background:#0f2233;font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;color:#1b2733}
main{max-width:760px;margin:0 auto;padding:24px 16px}
.card{background:#fff;border-radius:12px;padding:24px;box-shadow:0 8px 30px rgba(0,0,0,.25)}
.beta{background:#b42318;color:#fff;font-weight:600;font-size:13px;text-align:center;padding:calc(6px + env(safe-area-inset-top)) 12px 6px}
img{display:block;max-width:260px;width:100%;margin:0 auto 8px}
h1{font-size:22px;margin:8px 0 12px}h2{font-size:17px;margin:20px 0 8px}
input{font:inherit;padding:10px;border:1px solid #c7d0d9;border-radius:8px;width:100%;max-width:340px;box-sizing:border-box;margin:4px 0 12px}
.btn{display:inline-block;font:inherit;font-weight:600;padding:10px 16px;border-radius:8px;border:1px solid #c7d0d9;background:#fff;color:#1b2733;text-decoration:none;cursor:pointer}
.btn.primary{background:#0b5cad;border-color:#0b5cad;color:#fff}.btn.danger{background:#b42318;border-color:#b42318;color:#fff}
.err{color:#b42318;font-weight:600}
table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:left;border-bottom:1px solid #e3e8ee;padding:8px 6px;vertical-align:top}
li{margin:6px 0}
`;

/** The CSP sources that allow these blocks and nothing else inline. */
export const INLINE_CSS_HASHES = [SIGN_DOOR_CSS, BETA_BANNER_CSS, BETA_PAGE_CSS]
  .map((css) => `'sha256-${crypto.createHash('sha256').update(css, 'utf8').digest('base64')}'`);
