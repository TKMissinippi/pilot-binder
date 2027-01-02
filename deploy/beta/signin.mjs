// Signs a demo account in to a running beta, as a person would: the password, then the account's code from /beta/help.
export const cookieOf = (res, name) => (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith(`${name}=`));

/** The cookies of a full session, or null. `gate` is the access code's cookie. */
export async function signIn(base, gate, email, password = process.env.PB_DEMO_PASSWORD || 'Demo-binder-2026!') {
  const post = (path, cookie, body) => fetch(`${base}${path}`, { method: 'POST', headers: { cookie, 'x-pb-request': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const first = cookieOf(await post('/api/auth/signin', gate, { email, password }), '__Host-pb_session');
  if (!first) return null;
  // A code works once, so right after another sign-in the page has none until the next half minute.
  for (let i = 0; i < 8; i++) {
    const page = await (await fetch(`${base}/beta/help`, { headers: { cookie: gate } })).text();
    const code = new RegExp(`data-code="${email}">[^<]*<b>(\\d{3}) (\\d{3})</b>`).exec(page);
    const r = code && await post('/api/auth/code', `${gate}; ${first}`, { code: code[1] + code[2] });
    if (r?.ok) return `${gate}; ${cookieOf(r, '__Host-pb_session')}`;
    await new Promise((ok) => setTimeout(ok, 5000));
  }
  return null;
}
