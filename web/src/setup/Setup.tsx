// The setup wizard IT sees right after the installer: /setup on the new server. Every step saves as it goes and
// tests what it set up for real (from the server, as the service), so a closed browser loses nothing and a green
// tick means it works. See server/src/setup/routes.ts for the API.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, ApiError } from '../api';
import { errText, Loading, useAction } from '../ui';

interface Probe { ok: boolean; detail: string; warn?: boolean }
interface Cred { appId: string; spId?: string; useSecret?: boolean; ok?: boolean; detail?: string }
interface Answers {
  company?: { name: string; timezone: string; publicUrl: string; port: number; logo?: boolean };
  admin?: { userId: number; email: string; name: string };
  tls?: { kind: string; summary?: string };
  m365?: { mode: 'auto' | 'manual' | 'off'; tenantId?: string; tenantName?: string; signedInAs?: string; useSignIn?: boolean; useSharePoint?: boolean; signIn?: Cred; storage?: Cred;
    sharepoint?: { siteId: string; siteName: string; siteUrl: string; driveId: string; driveName: string; root: string; ok?: boolean; detail?: string } };
  mail?: { mode: 'graph' | 'smtp' | 'off'; from?: string; smtpHost?: string; smtpPort?: number; smtpSecure?: boolean; smtpUser?: string; smtpFrom?: string };
  backups?: { dir: string; offsiteDir?: string; appendOnly?: boolean; spFolder?: string; tested?: Record<string, { ok: boolean; detail: string }> };
  access?: { mode: 'appproxy' | 'vpn' | 'later'; test?: Probe; signIn?: 'microsoft' | 'both'; signUrl?: string; signPort?: number };
  av?: { mode: 'defender' | 'off' };
}
interface State {
  answers: Answers; keyBackedUpAt: string | null; lastStartError: string | null; secretsSaved: string[];
  admins: { id: number; email: string; name: string }[];
  machine: { hostname: string; fqdn: string; platform: string; user: string };
  paths: { configDir: string; dataDir: string; masterKey: string; backupDir: string };
  defaults: { company: { name: string; timezone: string; publicUrl: string; port: number }; backupDir: string; av: 'defender' | 'off' };
  defenderAvailable: boolean;
}

const STEPS = [
  ['company', 'Company and address'], ['admin', 'First administrator'], ['key', 'Master key'], ['tls', 'HTTPS certificate'],
  ['m365', 'Microsoft 365'], ['mail', 'Email'], ['backups', 'Backups'], ['access', 'Outside access and virus scan'], ['finish', 'Check and finish'],
] as const;
type StepId = (typeof STEPS)[number][0];

export function Setup() {
  const [status, setStatus] = useState<{ setup: boolean; pending: boolean; unlocked: boolean; lastStartError: string | null } | null | 'normal'>(null);
  const [finished, setFinished] = useState<{ publicUrl: string; port: number } | null>(null);
  useEffect(() => {
    fetch('/api/setup/status', { credentials: 'same-origin' }).then(async (r) => {
      const ct = r.headers.get('content-type') ?? '';
      if (r.ok && ct.includes('json')) setStatus(await r.json()); else setStatus('normal');
    }, () => setStatus('normal'));
  }, []);
  if (finished) return <Frame><Starting {...finished} /></Frame>;
  if (status === null) return <Frame><Loading /></Frame>;
  if (status === 'normal' || !status.pending) return <Frame><div className="card col"><h1>Pilot Binder is set up</h1><p>This server has finished its setup. To change settings, IT runs <code>.\pb.cmd reconfigure</code> on the server (or "Pilot Binder setup" in the Start menu), which gives a new setup code.</p><a className="btn primary" href="/">Sign in</a></div></Frame>;
  if (!status.unlocked) return <Frame><Unlock onDone={() => setStatus({ ...status, unlocked: true })} /></Frame>;
  return <Wizard lastStartError={status.lastStartError} onFinished={setFinished} />;
}

function Frame({ children }: { children: ReactNode }) {
  return <div className="setup-page"><div className="setup-narrow"><div className="setup-brand"><img src="/missinippi-logo.png" alt="" /><b>Pilot Binder setup</b></div>{children}</div></div>;
}

function Unlock({ onDone }: { onDone: () => void }) {
  const fromLink = new URLSearchParams(location.hash.slice(1)).get('code') ?? '';
  const [code, setCode] = useState(fromLink);
  const { busy, err, run } = useAction();
  const go = async (c: string) => { if (await run(() => api.post('/setup/unlock', { code: c }))) { history.replaceState(null, '', '/setup'); onDone(); } };
  useEffect(() => {
    if (fromLink) void go(fromLink); // the installer's "open setup" link carries the code
    const onHash = () => { const c = new URLSearchParams(location.hash.slice(1)).get('code'); if (c) { setCode(c); void go(c); } };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <form className="card col" onSubmit={(e) => { e.preventDefault(); void go(code); }}>
      <h1>Welcome</h1>
      <p className="small">Type the setup code the installer showed. If you closed it, get a new one on the server from the Start menu: <b>Pilot Binder › Pilot Binder setup</b> (it asks for administrator rights and opens this page with a new code).</p>
      <label className="field"><span>Setup code</span><input value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="XXXX-XXXX-XXXX" autoFocus autoComplete="off" spellCheck={false} /></label>
      {err && <div className="flash err">{err}</div>}
      <button className="btn primary" disabled={busy || code.length < 4}>Continue</button>
    </form>
  );
}

function Wizard({ lastStartError, onFinished }: { lastStartError: string | null; onFinished: (f: { publicUrl: string; port: number }) => void }) {
  const [st, setSt] = useState<State | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [step, setStep] = useState<StepId>('company');
  const reload = () => api.get<State>('/setup/state').then(setSt, (e) => setErr(errText(e)));
  useEffect(() => { void reload(); }, []);
  if (!st) return <Frame><Loading error={err} /></Frame>;
  const done: Record<StepId, boolean | 'warn'> = {
    company: !!st.answers.company, admin: !!st.answers.admin || st.admins.length > 0, key: !!st.keyBackedUpAt, tls: !!st.answers.tls,
    m365: !!st.answers.m365 && (st.answers.m365.mode === 'off' ? 'warn' : !!(st.answers.m365.storage?.ok && (!st.answers.m365.useSharePoint || st.answers.m365.sharepoint?.ok))),
    mail: !!st.answers.mail && (st.answers.mail.mode === 'off' ? 'warn' : true), backups: !!st.answers.backups?.tested?.dir?.ok && (st.answers.backups.offsiteDir || st.answers.backups.spFolder ? true : 'warn'),
    access: !!st.answers.access && !!st.answers.av, finish: false,
  };
  const idx = STEPS.findIndex(([id]) => id === step);
  const next = () => { void reload(); setStep(STEPS[Math.min(idx + 1, STEPS.length - 1)][0]); window.scrollTo(0, 0); };
  const props = { st, reload, next };
  return (
    <div className="setup-page">
      <div className="setup-shell">
        <nav className="setup-steps" aria-label="Setup steps">
          <div className="setup-brand"><img src="/missinippi-logo.png" alt="" /><b>Pilot Binder setup</b></div>
          {STEPS.map(([id, label], i) => (
            <button key={id} className={step === id ? 'on' : ''} aria-current={step === id ? 'step' : undefined} onClick={() => setStep(id)}>
              <span className={`setup-dot ${done[id] === true ? 'ok' : done[id] === 'warn' ? 'warn' : ''}`}>{done[id] === true ? '✓' : done[id] === 'warn' ? '!' : i + 1}</span>{label}
            </button>
          ))}
          <div className="tiny" style={{ marginTop: 'auto', color: 'var(--nav-muted)', padding: '12px 8px 0' }}>Server {st.machine.fqdn}<br />Service account {st.machine.user}</div>
        </nav>
        <main className="setup-main">
          {lastStartError && <div className="flash err">The service could not start with the settings saved last time: {lastStartError}. Fix the step concerned, then finish again.</div>}
          {step === 'company' && <Company {...props} />}
          {step === 'admin' && <Admin {...props} />}
          {step === 'key' && <MasterKey {...props} />}
          {step === 'tls' && <Certificate {...props} />}
          {step === 'm365' && <Microsoft365 {...props} />}
          {step === 'mail' && <Email {...props} />}
          {step === 'backups' && <Backups {...props} />}
          {step === 'access' && <Access {...props} />}
          {step === 'finish' && <Finish {...props} go={setStep} onFinished={onFinished} />}
        </main>
      </div>
    </div>
  );
}

type StepProps = { st: State; reload: () => Promise<void>; next: () => void };

function Head({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="col" style={{ gap: 6 }}><h1>{title}</h1>{children && <div className="muted">{children}</div>}</div>;
}
function Result({ r }: { r: Probe | null | undefined }) {
  if (!r) return null;
  return <div className={`flash ${r.ok ? (r.warn ? 'warn' : 'ok') : 'err'}`} role="status" style={{ whiteSpace: 'pre-wrap' }}>{r.ok ? (r.warn ? '⚠ ' : '✓ ') : '✗ '}{r.detail}</div>;
}
function Err({ err }: { err: string | null }) { return err ? <div className="flash err" style={{ whiteSpace: 'pre-wrap' }}>{err}</div> : null; }
function Copy({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [ok, setOk] = useState(false);
  return <button type="button" className="btn small" onClick={() => { void navigator.clipboard?.writeText(text).then(() => { setOk(true); setTimeout(() => setOk(false), 1500); }); }}>{ok ? 'Copied' : label}</button>;
}

// --- 1 ---------------------------------------------------------------------------------------------------------------

function Company({ st, next }: StepProps) {
  const d = st.answers.company ?? st.defaults.company;
  const [f, setF] = useState({ ...d });
  const [logoMsg, setLogoMsg] = useState<string | null>(null);
  const { busy, err, run } = useAction();
  const zones = (Intl as any).supportedValuesOf?.('timeZone') as string[] | undefined;
  const save = async () => { if (await run(() => api.put('/setup/company', { ...f, port: Number(f.port) }))) next(); };
  const logo = async (file: File | undefined) => {
    if (!file) return;
    const data = await new Promise<string>((r) => { const fr = new FileReader(); fr.onload = () => r(String(fr.result)); fr.readAsDataURL(file); });
    const ok = await run(() => api.put('/setup/logo', { image: data }));
    if (ok) setLogoMsg('Logo saved. It replaces the built-in one on the sign-in page and menu.');
  };
  return (
    <section className="card col">
      <Head title="Company and address">Who this binder is for, and the address people will type to open it.</Head>
      <label className="field"><span>Company name</span><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Missinippi Airways" /></label>
      <label className="field"><span>Time zone</span>
        {zones ? <select value={f.timezone} onChange={(e) => setF({ ...f, timezone: e.target.value })}>{zones.filter((z) => /^(America|Canada|Europe|UTC)/.test(z)).map((z) => <option key={z}>{z}</option>)}</select>
          : <input value={f.timezone} onChange={(e) => setF({ ...f, timezone: e.target.value })} />}
        <span className="hint">Expiry dates and the morning reminders use it.</span></label>
      <label className="field"><span>Address people will use</span><input value={f.publicUrl} onChange={(e) => setF({ ...f, publicUrl: e.target.value })} placeholder="https://pilotbinder.company.ca" />
        <span className="hint">For example the Entra application proxy address. It must start with https://. Microsoft sign-in sends people back to this address, and the HTTPS certificate must be for it. This server is {st.machine.fqdn}.</span></label>
      <label className="field" style={{ maxWidth: 220 }}><span>Port on this server</span><input type="number" value={f.port} onChange={(e) => setF({ ...f, port: Number(e.target.value) })} />
        <span className="hint">8443 unless IT says otherwise. A change applies at Finish.</span></label>
      <label className="field"><span>Company logo (optional)</span><input type="file" accept="image/png,image/jpeg" onChange={(e) => void logo(e.target.files?.[0])} />
        <span className="hint">PNG or JPEG, under 2 MB. A wide logo on a white or clear background looks best.</span></label>
      {logoMsg && <div className="flash ok">{logoMsg}</div>}
      <Err err={err} />
      <div><button className="btn primary" disabled={busy || !f.name || !f.publicUrl} onClick={save}>Save and continue</button></div>
    </section>
  );
}

// --- 2 ---------------------------------------------------------------------------------------------------------------

function Admin({ st, next }: StepProps) {
  const a = st.answers.admin;
  const [f, setF] = useState({ name: a?.name ?? '', email: a?.email ?? '', password: '', again: '' });
  const { busy, err, setErr, run } = useAction();
  const save = async () => {
    if (f.password !== f.again) return setErr('The two passwords are different.');
    if (await run(() => api.put('/setup/admin', { name: f.name, email: f.email, password: f.password }))) next();
  };
  return (
    <section className="card col">
      <Head title="First administrator">The person who runs Pilot Binder day to day (Flight Ops), not necessarily IT. They add everyone else from inside the app.</Head>
      {a && <div className="flash ok">✓ {a.name} ({a.email}) is set up. Fill this in again only to change it.</div>}
      <div className="split">
        <label className="field"><span>Name</span><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} autoComplete="name" /></label>
        <label className="field"><span>Work email</span><input type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} autoComplete="email" />
          <span className="hint">The same as their Microsoft 365 address, so they can also sign in with Microsoft.</span></label>
        <label className="field"><span>Password</span><input type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} autoComplete="new-password" /><span className="hint">At least 12 characters. A short sentence works well.</span></label>
        <label className="field"><span>Password again</span><input type="password" value={f.again} onChange={(e) => setF({ ...f, again: e.target.value })} autoComplete="new-password" /></label>
      </div>
      <p className="small muted">At their first sign-in they set up an authenticator app (two-step sign-in), as every staff member does.</p>
      <Err err={err} />
      <div className="row"><button className="btn primary" disabled={busy || !f.name || !f.email || !f.password} onClick={save}>Save and continue</button>{a && <button className="btn" onClick={next}>Keep as it is</button>}</div>
    </section>
  );
}

// --- 3 ---------------------------------------------------------------------------------------------------------------

function MasterKey({ st, next }: StepProps) {
  const [ticked, setTicked] = useState(!!st.keyBackedUpAt);
  const { busy, err, run } = useAction();
  return (
    <section className="card col">
      <Head title="Master key">The installer made a key that encrypts the database, the server copy of every document and every backup.</Head>
      <div className="flash warn">Without this key, the data and every backup are unreadable, including after a server failure. Nobody, including the makers of Pilot Binder, can recover it.</div>
      <ol className="small" style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 6 }}>
        <li>Download the key and put it in the company password vault, in an entry at least two people can open.</li>
        <li>Print it, or copy it to a USB key, and keep it sealed in the safe, away from this server.</li>
        <li>Delete the downloaded file from this computer. Never email it.</li>
      </ol>
      <div className="small muted">On the server it stays at <code>{st.paths.masterKey}</code>, readable only by administrators and the service. This download works only while setup is open.</div>
      <div><a className="btn" href="/api/setup/master-key" download>Download the master key</a></div>
      <label className="check"><input type="checkbox" checked={ticked} onChange={(e) => setTicked(e.target.checked)} /><span>A copy of the master key is in the company password vault.</span></label>
      <Err err={err} />
      <div className="row"><button className="btn primary" disabled={busy || !ticked} onClick={async () => { if (st.keyBackedUpAt || await run(() => api.post('/setup/master-key/confirm'))) next(); }}>Continue</button>
        <button className="btn" onClick={next}>Do this later</button></div>
    </section>
  );
}

// --- 4 ---------------------------------------------------------------------------------------------------------------

interface CertInfo { kind: string; publicUrl: string; info: { subject: string; issuer: string; names: string[]; validTo: string; selfSigned: boolean } | null; verdict: Probe }
function Certificate({ next }: StepProps) {
  const [c, setC] = useState<CertInfo | null>(null);
  const [mode, setMode] = useState<'keep' | 'pfx' | 'pem'>('keep');
  const [pfx, setPfx] = useState<{ file?: File; pass: string }>({ pass: '' });
  const [pem, setPem] = useState({ cert: '', key: '' });
  const { busy, err, run } = useAction();
  useEffect(() => { void api.get<CertInfo>('/setup/tls').then(setC); }, []);
  const readText = (f: File) => f.text();
  const readB64 = (f: File) => new Promise<string>((r) => { const fr = new FileReader(); fr.onload = () => r(String(fr.result)); fr.readAsDataURL(f); });
  const apply = async () => {
    let r: CertInfo | undefined;
    if (mode === 'keep') r = await run(() => api.post<CertInfo>('/setup/tls/selfsigned'));
    else if (mode === 'pfx') r = await run(async () => api.post<CertInfo>('/setup/tls/upload', { kind: 'pfx', pfx: await readB64(pfx.file!), passphrase: pfx.pass }));
    else r = await run(() => api.post<CertInfo>('/setup/tls/upload', { kind: 'pem', cert: pem.cert, key: pem.key }));
    if (r) { setC(r); if (r.verdict.ok) next(); }
  };
  return (
    <section className="card col">
      <Head title="HTTPS certificate">Browsers and Microsoft's application proxy check this certificate. It must be for {c ? new URL(c.publicUrl).hostname : 'the address from step 1'}.</Head>
      {c?.info && <div className="small"><b>Now:</b> {c.info.subject}, issued by {c.info.issuer}, for {c.info.names.join(', ')}, until {c.info.validTo.slice(0, 10)}.</div>}
      {c && <Result r={c.verdict} />}
      <div className="col" style={{ gap: 8 }}>
        <label className="check"><input type="radio" checked={mode === 'pfx'} onChange={() => setMode('pfx')} /><span><b>Use the company's certificate (.pfx file)</b><span className="tiny muted" style={{ display: 'block' }}>Recommended. Export it from the company CA or the certificate store with its private key and a password.</span></span></label>
        <label className="check"><input type="radio" checked={mode === 'pem'} onChange={() => setMode('pem')} /><span><b>Use the company's certificate (PEM files)</b><span className="tiny muted" style={{ display: 'block' }}>A certificate (.crt/.pem, with the intermediates) and an unencrypted private key (.key).</span></span></label>
        <label className="check"><input type="radio" checked={mode === 'keep'} onChange={() => setMode('keep')} /><span><b>Use a temporary self-signed certificate for now</b><span className="tiny muted" style={{ display: 'block' }}>Fine for testing and for setup. Browsers warn about it; replace it before people start using the binder.</span></span></label>
      </div>
      {mode === 'pfx' && <div className="split">
        <label className="field"><span>.pfx file</span><input type="file" accept=".pfx,.p12" onChange={(e) => setPfx({ ...pfx, file: e.target.files?.[0] })} /></label>
        <label className="field"><span>Its password</span><input type="password" value={pfx.pass} onChange={(e) => setPfx({ ...pfx, pass: e.target.value })} autoComplete="off" /><span className="hint">Kept encrypted on the server and never shown again.</span></label>
      </div>}
      {mode === 'pem' && <div className="split">
        <label className="field"><span>Certificate file</span><input type="file" accept=".crt,.pem,.cer" onChange={async (e) => e.target.files?.[0] && setPem({ ...pem, cert: await readText(e.target.files[0]) })} /></label>
        <label className="field"><span>Private key file</span><input type="file" accept=".key,.pem" onChange={async (e) => e.target.files?.[0] && setPem({ ...pem, key: await readText(e.target.files[0]) })} /></label>
      </div>}
      <Err err={err} />
      <div className="row"><button className="btn primary" disabled={busy || (mode === 'pfx' && !pfx.file) || (mode === 'pem' && (!pem.cert || !pem.key))} onClick={apply}>{mode === 'keep' ? 'Use the temporary certificate' : 'Check and use this certificate'}</button>
        {c?.verdict.ok && <button className="btn" onClick={next}>Keep the current one</button>}</div>
      <div className="tiny muted">The new certificate is used from Finish. Until then this page keeps the installer's certificate.</div>
    </section>
  );
}

// --- 5 ---------------------------------------------------------------------------------------------------------------

function Microsoft365({ st, reload, next }: StepProps) {
  const m = st.answers.m365;
  const [mode, setMode] = useState<'auto' | 'manual' | 'off'>(m?.mode ?? 'auto');
  const [useSignIn, setUseSignIn] = useState(m?.useSignIn ?? true);
  const { busy, err, run } = useAction();
  const choose = async (v: typeof mode) => { setMode(v); await run(() => api.put('/setup/m365/mode', { mode: v, useSignIn, useSharePoint: v !== 'off' })); await reload(); };
  return (
    <section className="card col">
      <Head title="Microsoft 365">Documents go to a SharePoint library, people can sign in with their Microsoft work account, and email goes out from one company mailbox. Nothing outside that one site and that one mailbox is reachable by the app.</Head>
      <div className="seg" role="radiogroup" aria-label="How to connect">
        {([['auto', 'Set it up for me (recommended)'], ['manual', 'Enter the details myself'], ['off', 'Not now']] as const).map(([v, l]) => <button key={v} role="radio" aria-pressed={mode === v} aria-checked={mode === v} onClick={() => void choose(v)}>{l}</button>)}
      </div>
      <label className="check"><input type="checkbox" checked={useSignIn} onChange={async (e) => { setUseSignIn(e.target.checked); await run(() => api.put('/setup/m365/mode', { mode, useSignIn: e.target.checked, useSharePoint: mode !== 'off' })); await reload(); }} /><span>Let people sign in with their Microsoft work account (the company's MFA and Conditional Access then apply). Email and password sign-in stays available for anyone without one.</span></label>
      <Err err={err} />
      {mode === 'auto' && <Auto st={st} reload={reload} busy={busy} />}
      {mode === 'manual' && <Manual st={st} reload={reload} />}
      {mode === 'off' && <div className="flash warn">Documents are kept encrypted on this server only, and people sign in with email and password. You can connect Microsoft 365 later by running the setup again.</div>}
      {(mode === 'auto' || mode === 'manual') && m?.storage?.ok && <Library st={st} reload={reload} />}
      <div><button className="btn primary" onClick={next}>Continue</button></div>
    </section>
  );
}

function Auto({ st, reload }: { st: State; reload: () => Promise<void>; busy: boolean }) {
  const m = st.answers.m365;
  const [dc, setDc] = useState<{ userCode: string; verificationUri: string } | null>(null);
  const [who, setWho] = useState<{ name: string; upn: string; tenantName: string } | null>(null);
  const [steps, setSteps] = useState<string[] | null>(null);
  const { busy, err, setErr, run } = useAction();
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current); }, []);
  const poll = async () => {
    try {
      const r = await api.get<{ state: string; who?: { name: string; upn: string; tenantName: string } }>('/setup/m365/signin/poll');
      if (r.state === 'done') { setWho(r.who!); setDc(null); return; }
      if (r.state === 'expired') { setDc(null); setErr('The code expired before anyone signed in. Start again.'); return; }
      timer.current = window.setTimeout(() => void poll(), 3000);
    } catch (e) { setDc(null); setErr(errText(e)); }
  };
  const start = async () => { const r = await run(() => api.post<{ userCode: string; verificationUri: string }>('/setup/m365/signin/start')); if (r) { setDc(r); void poll(); } };
  const create = async () => { const r = await run(() => api.post<{ ok: boolean; steps: string[] }>('/setup/m365/apps')); if (r) { setSteps(r.steps); if (!r.ok) setErr('Entra has not accepted the new apps yet. Wait a minute and press the button again: it reuses what was made.'); await reload(); } };
  return (
    <div className="col">
      <div className="setup-box col">
        <h3>1. Sign in as a Microsoft 365 administrator</h3>
        <p className="small" style={{ margin: 0 }}>A <b>Global Administrator</b> (or Privileged Role Administrator) must approve the permissions the setup needs. Microsoft does not allow any software to skip that, and it is shown on Microsoft's own page. The sign-in uses Microsoft's "Microsoft Graph Command Line Tools" app, is used only during this setup, and is never saved.</p>
        {who || m?.signedInAs ? <div className="flash ok">✓ Signed in as {who?.upn ?? m?.signedInAs} ({who?.tenantName ?? m?.tenantName})</div> : null}
        {dc ? (
          <div className="col" style={{ gap: 8 }}>
            <div>On any computer, open <a href={dc.verificationUri} target="_blank" rel="noreferrer">{dc.verificationUri}</a> and type this code:</div>
            <div className="row"><code className="setup-code">{dc.userCode}</code><Copy text={dc.userCode} /></div>
            <div className="small muted">Then sign in, and tick <b>Consent on behalf of your organization</b> before Accept. This page carries on by itself.</div>
          </div>
        ) : <div><button className="btn" disabled={busy} onClick={start}>{who || m?.signedInAs ? 'Sign in again' : 'Sign in to Microsoft 365'}</button></div>}
      </div>
      <div className="setup-box col">
        <h3>2. Create the app registrations</h3>
        <p className="small" style={{ margin: 0 }}>Creates <b>Pilot Binder sign-in</b>{st.answers.m365?.useSignIn === false ? ' (skipped: Microsoft sign-in is off)' : ''} and <b>Pilot Binder storage</b> (Sites.Selected: no site at all until the next step), each with a certificate made on this server, and grants admin consent. No client secret is created, so nothing expires in 6 months. It can take two minutes while Entra catches up.</p>
        <div><button className="btn" disabled={busy || !(who || (m?.signedInAs && m.tenantId))} onClick={create}>{busy ? 'Working…' : m?.storage ? 'Create them again (reuses them)' : 'Create the app registrations'}</button></div>
        {steps && <ul className="steps">{steps.map((s, i) => <li key={i}>{s}</li>)}</ul>}
        {!steps && m?.storage && <Result r={{ ok: !!m.storage.ok, detail: `Storage app ${m.storage.appId}${m.signIn ? `, sign-in app ${m.signIn.appId}` : ''}: ${m.storage.detail ?? ''}` }} />}
      </div>
      <Err err={err} />
    </div>
  );
}

function Manual({ st, reload }: { st: State; reload: () => Promise<void> }) {
  const m = st.answers.m365;
  const [f, setF] = useState({ tenantId: m?.tenantId ?? '', signInClientId: m?.signIn?.appId ?? '', signInCredential: m?.signIn?.useSecret ? 'secret' : 'cert', signInSecret: '', storageClientId: m?.storage?.appId ?? '', storageCredential: m?.storage?.useSecret ? 'secret' : 'cert', storageSecret: '' });
  const [res, setRes] = useState<{ signIn?: Probe; storage?: Probe } | null>(null);
  const { busy, err, run } = useAction();
  const host = new URL(st.answers.company?.publicUrl ?? st.defaults.company.publicUrl).hostname;
  const redirect = `${st.answers.company?.publicUrl ?? st.defaults.company.publicUrl}/api/auth/entra/callback`;
  const check = async () => {
    const r = await run(() => api.post<{ ok: boolean; results: { signIn?: Probe; storage?: Probe } }>('/setup/m365/manual', { ...f, useSignIn: m?.useSignIn !== false, useSharePoint: true }));
    if (r) { setRes(r.results); await reload(); }
  };
  const credField = (which: 'signIn' | 'storage', cid: string) => {
    const credKey = which === 'signIn' ? 'signInCredential' : 'storageCredential';
    const secKey = which === 'signIn' ? 'signInSecret' : 'storageSecret';
    const saved = st.secretsSaved.includes(which === 'signIn' ? 'PB_ENTRA_CLIENT_SECRET' : 'PB_GRAPH_CLIENT_SECRET');
    return <>
      <label className="field"><span>Client ID (Application ID)</span><input value={(f as any)[which === 'signIn' ? 'signInClientId' : 'storageClientId']} onChange={(e) => setF({ ...f, [which === 'signIn' ? 'signInClientId' : 'storageClientId']: e.target.value.trim() })} placeholder="00000000-0000-0000-0000-000000000000" /></label>
      <div className="row small">
        <label className="check"><input type="radio" checked={(f as any)[credKey] === 'cert'} onChange={() => setF({ ...f, [credKey]: 'cert' })} />Certificate (recommended): <a href={`/api/setup/m365/cert/${cid}`} download>download the .cer</a> and upload it under Certificates &amp; secrets</label>
        <label className="check"><input type="radio" checked={(f as any)[credKey] === 'secret'} onChange={() => setF({ ...f, [credKey]: 'secret' })} />Client secret</label>
      </div>
      {(f as any)[credKey] === 'secret' && <label className="field"><span>Client secret value</span><input type="password" value={(f as any)[secKey]} onChange={(e) => setF({ ...f, [secKey]: e.target.value })} autoComplete="off" placeholder={saved ? 'Saved (leave empty to keep it)' : ''} /><span className="hint">Kept encrypted on the server, never shown again. Secrets expire: put a reminder in the calendar to renew it.</span></label>}
    </>;
  };
  return (
    <div className="col">
      <p className="small" style={{ margin: 0 }}>Follow docs/INSTALL.md steps 3 and 4 in the Entra admin centre (App registrations, New registration), then paste the IDs here. Values to use: name <b>Pilot Binder sign-in ({host})</b>, redirect URI (Web) <code>{redirect}</code> <Copy text={redirect} />; and <b>Pilot Binder storage ({host})</b> with the application permission <b>Sites.Selected</b> and admin consent.</p>
      <label className="field"><span>Directory (tenant) ID</span><input value={f.tenantId} onChange={(e) => setF({ ...f, tenantId: e.target.value.trim() })} placeholder="00000000-0000-0000-0000-000000000000" /></label>
      {m?.useSignIn !== false && <div className="setup-box col"><h3>Pilot Binder sign-in</h3>{credField('signIn', 'signin')}<Result r={res?.signIn} /></div>}
      <div className="setup-box col"><h3>Pilot Binder storage</h3>{credField('storage', 'storage')}<Result r={res?.storage} /></div>
      <Err err={err} />
      <div><button className="btn" disabled={busy || !f.tenantId} onClick={check}>{busy ? 'Checking with Entra…' : 'Check these with Microsoft'}</button></div>
    </div>
  );
}

function Library({ st, reload }: { st: State; reload: () => Promise<void> }) {
  const m = st.answers.m365!;
  const auto = m.mode === 'auto' && !!m.signedInAs;
  const [q, setQ] = useState('');
  const [sites, setSites] = useState<{ id: string; name: string; url: string }[] | null>(null);
  const [site, setSite] = useState<{ id: string; name: string; url: string } | null>(m.sharepoint ? { id: m.sharepoint.siteId, name: m.sharepoint.siteName, url: m.sharepoint.siteUrl } : null);
  const [libs, setLibs] = useState<{ id: string; name: string }[] | null>(null);
  const [drive, setDrive] = useState(m.sharepoint?.driveId ?? '');
  const [root, setRoot] = useState(m.sharepoint?.root ?? 'Pilot Binders');
  const [out, setOut] = useState<{ ok: boolean; notes: string[] } | null>(null);
  const { busy, err, run } = useAction();
  const find = async () => {
    const isUrl = /^https:\/\//.test(q);
    const r = await run(() => api.get<{ id: string; name: string; url: string }[]>(`/setup/m365/sites?${isUrl ? `url=${encodeURIComponent(q)}` : `q=${encodeURIComponent(q)}`}`));
    if (r) { setSites(r); if (r.length === 1) void pick(r[0]); }
  };
  const pick = async (s: { id: string; name: string; url: string }) => { setSite(s); setLibs(null); const r = await run(() => api.get<{ id: string; name: string }[]>(`/setup/m365/sites/${encodeURIComponent(s.id)}/libraries`)); if (r) { setLibs(r); if (r.length === 1) setDrive(r[0].id); } };
  const connect = async () => {
    const lib = libs?.find((l) => l.id === drive) ?? { id: drive, name: m.sharepoint?.driveName ?? '' };
    const r = await run(() => api.post<{ ok: boolean; notes: string[] }>('/setup/m365/sharepoint', { siteId: site!.id, siteName: site!.name, siteUrl: site!.url, driveId: lib.id, driveName: lib.name, root }));
    if (r) { setOut(r); await reload(); }
  };
  return (
    <div className="setup-box col">
      <h3>3. Choose where the binders go in SharePoint</h3>
      {m.sharepoint && <Result r={{ ok: !!m.sharepoint.ok, detail: `${m.sharepoint.siteName} › ${m.sharepoint.driveName} › ${m.sharepoint.root}. ${m.sharepoint.detail ?? ''}` }} />}
      <p className="small" style={{ margin: 0 }}>{auto ? 'Search for the site (for example Flight Ops), or paste its address.' : 'Paste the site address. A SharePoint administrator must first grant the storage app write access to it (docs/INSTALL.md step 4).'}</p>
      <div className="row"><input className="grow setup-input" value={q} onChange={(e) => setQ(e.target.value)} placeholder={auto ? 'Flight Ops, or https://company.sharepoint.com/sites/FlightOps' : 'https://company.sharepoint.com/sites/FlightOps'} onKeyDown={(e) => e.key === 'Enter' && void find()} />
        <button className="btn" disabled={busy || !q} onClick={find}>Find</button></div>
      {sites && sites.length > 1 && <div className="chips">{sites.map((s) => <button key={s.id} className={`chip ${site?.id === s.id ? 'on' : ''}`} onClick={() => void pick(s)} title={s.url}>{s.name}</button>)}</div>}
      {sites && sites.length === 0 && <div className="small muted">No site found.</div>}
      {site && libs && <div className="split">
        <label className="field"><span>Document library in {site.name}</span><select value={drive} onChange={(e) => setDrive(e.target.value)}><option value="">Choose…</option>{libs.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></label>
        <label className="field"><span>Folder for the binders</span><input value={root} onChange={(e) => setRoot(e.target.value)} /><span className="hint">Made if missing. One sub-folder per pilot, one per PTR section.</span></label>
      </div>}
      {site && drive && <div><button className="btn" disabled={busy} onClick={connect}>{busy ? 'Granting and testing (up to 3 minutes)…' : auto ? 'Give the app access to this site only, and test it' : 'Test writing there'}</button></div>}
      {out && <ul className="steps">{out.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
      <Err err={err} />
    </div>
  );
}

// --- 6 ---------------------------------------------------------------------------------------------------------------

function Email({ st, reload, next }: StepProps) {
  const a = st.answers.mail;
  const m365 = st.answers.m365?.storage ? true : false;
  const [f, setF] = useState({ mode: a?.mode ?? (m365 ? 'graph' : 'off'), from: a?.from ?? '', smtpHost: a?.smtpHost ?? 'smtp.office365.com', smtpPort: a?.smtpPort ?? 587, smtpSecure: a?.smtpSecure ?? false, smtpUser: a?.smtpUser ?? '', smtpPass: '', smtpFrom: a?.smtpFrom ?? '' });
  const [script, setScript] = useState<string | null>(null);
  const [to, setTo] = useState(st.answers.admin?.email ?? '');
  const [test, setTest] = useState<{ ok: boolean; detail: string } | null>(null);
  const { busy, err, run } = useAction();
  const save = async () => {
    const r = await run(() => api.put('/setup/mail', f.mode === 'graph' ? { mode: 'graph', from: f.from } : f.mode === 'smtp' ? { ...f, smtpPass: f.smtpPass || undefined, from: undefined } : { mode: 'off' }));
    if (r) { await reload(); if (f.mode === 'graph') { const s = await run(() => api.get<{ script: string }>('/setup/mail/script')); if (s) setScript(s.script); } }
    return r;
  };
  // Changes not saved yet: Continue saves them, and the test email waits for them.
  const dirty = !a || a.mode !== f.mode || !!f.smtpPass
    || (f.mode === 'graph' && (a.from ?? '') !== f.from)
    || (f.mode === 'smtp' && ((a.smtpHost ?? '') !== f.smtpHost || (a.smtpPort ?? 587) !== f.smtpPort || !!a.smtpSecure !== f.smtpSecure || (a.smtpUser ?? '') !== f.smtpUser || (a.smtpFrom ?? '') !== f.smtpFrom));
  return (
    <section className="card col">
      <Head title="Email">Reminders, expiry warnings and invitations are sent from one mailbox.</Head>
      <div className="col" style={{ gap: 8 }}>
        <label className="check"><input type="radio" checked={f.mode === 'graph'} disabled={!m365} onChange={() => setF({ ...f, mode: 'graph' })} /><span><b>Through Microsoft 365 (recommended)</b><span className="tiny muted" style={{ display: 'block' }}>{m365 ? 'No mailbox password. An Exchange administrator limits the app to this one mailbox.' : 'Set up Microsoft 365 first.'}</span></span></label>
        <label className="check"><input type="radio" checked={f.mode === 'smtp'} onChange={() => setF({ ...f, mode: 'smtp' })} /><span><b>Through an SMTP server</b><span className="tiny muted" style={{ display: 'block' }}>An on-site relay or another mail server.</span></span></label>
        <label className="check"><input type="radio" checked={f.mode === 'off'} onChange={() => setF({ ...f, mode: 'off' })} /><span><b>No email for now</b><span className="tiny muted" style={{ display: 'block' }}>People still see their reminders in the app.</span></span></label>
      </div>
      {f.mode === 'graph' && <label className="field"><span>Send from this mailbox</span><input type="email" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} placeholder="pilotbinder@company.ca" /><span className="hint">A shared mailbox is ideal (it needs no licence).</span></label>}
      {f.mode === 'smtp' && <div className="split">
        <label className="field"><span>SMTP server</span><input value={f.smtpHost} onChange={(e) => setF({ ...f, smtpHost: e.target.value })} /></label>
        <label className="field"><span>Port</span><input type="number" value={f.smtpPort} onChange={(e) => setF({ ...f, smtpPort: Number(e.target.value) })} /><span className="hint">587 with STARTTLS, or 465 with TLS.</span></label>
        <label className="field"><span>User name (if it needs one)</span><input value={f.smtpUser} onChange={(e) => setF({ ...f, smtpUser: e.target.value })} autoComplete="off" /></label>
        <label className="field"><span>Password</span><input type="password" value={f.smtpPass} onChange={(e) => setF({ ...f, smtpPass: e.target.value })} autoComplete="off" placeholder={st.secretsSaved.includes('PB_SMTP_PASS') ? 'Saved (leave empty to keep it)' : ''} /><span className="hint">Kept encrypted, never shown again.</span></label>
        <label className="field"><span>From</span><input value={f.smtpFrom} onChange={(e) => setF({ ...f, smtpFrom: e.target.value })} placeholder="Pilot Binder <pilotbinder@company.ca>" /></label>
        <label className="check" style={{ alignSelf: 'end' }}><input type="checkbox" checked={f.smtpSecure} onChange={(e) => setF({ ...f, smtpSecure: e.target.checked })} />TLS from the start (port 465)</label>
      </div>}
      <Err err={err} />
      <div className="row"><button className="btn" disabled={busy || !dirty || (f.mode === 'graph' && !f.from)} onClick={() => void save()}>Save</button>
        {dirty && a && <span className="small muted">Changes not saved yet. Continue saves them.</span>}</div>
      {script && <div className="setup-box col">
        <h3>For the Exchange administrator</h3>
        <p className="small" style={{ margin: 0 }}>Microsoft only allows "send as this one mailbox" from Exchange Online PowerShell, not from here. Run this once (it is filled in with your apps and mailbox), then send a test below. It can take up to 2 hours to apply; until then the test says 403.</p>
        <pre className="setup-pre">{script}</pre>
        <div><Copy text={script} label="Copy the commands" /></div>
      </div>}
      {f.mode !== 'off' && dirty && <div className="small muted">Save to send a test email.</div>}
      {f.mode !== 'off' && a && !dirty && <div className="row">
        <input className="setup-input" type="email" value={to} onChange={(e) => setTo(e.target.value)} placeholder="you@company.ca" />
        <button className="btn" disabled={busy || !to} onClick={async () => { const r = await run(() => api.post<{ ok: boolean; detail: string }>('/setup/mail/test', { to })); if (r) setTest(r); }}>Send a test email</button>
      </div>}
      <Result r={test} />
      <div><button className="btn primary" disabled={busy} onClick={async () => { if (dirty) { if (!(await save())) return; } next(); }}>Continue</button></div>
    </section>
  );
}

// --- 7 ---------------------------------------------------------------------------------------------------------------

function Backups({ st, reload, next }: StepProps) {
  const b = st.answers.backups;
  const sp = !!st.answers.m365?.sharepoint?.ok;
  const [f, setF] = useState({ dir: b?.dir ?? st.defaults.backupDir, offsiteDir: b?.offsiteDir ?? '', appendOnly: b?.appendOnly ?? true, spFolder: b?.spFolder ?? '' });
  const [res, setRes] = useState<Record<string, Probe>>({});
  const { busy, err, run } = useAction();
  const save = () => run(() => api.put('/setup/backups', { dir: f.dir, offsiteDir: f.offsiteDir || undefined, appendOnly: f.appendOnly, spFolder: f.spFolder || undefined }));
  const test = async (target: string) => { if (!(await save())) return; const r = await run(() => api.post<Probe>('/setup/backups/test', { target })); if (r) { setRes({ ...res, [target]: r }); await reload(); } };
  return (
    <section className="card col">
      <Head title="Backups">Every night the app takes an encrypted backup and test-restores it, plus a quick copy of the database every hour. Each test below writes a small file as the service, so a green tick means the service itself can write there.</Head>
      <label className="field"><span>Backup folder on this server</span><input value={f.dir} onChange={(e) => setF({ ...f, dir: e.target.value })} placeholder="E:\PilotBinderBackups" /><span className="hint">Another disk than the data ({st.paths.dataDir}), so one failed disk does not take both.</span></label>
      <div><button className="btn small" disabled={busy || !f.dir} onClick={() => void test('dir')}>Test</button></div>
      <Result r={res.dir ?? (b?.tested?.dir as Probe | undefined)} />
      <div className="setup-box col">
        <h3>Off-site copy (strongly recommended)</h3>
        <p className="small" style={{ margin: 0 }}>A second copy away from this server, so a fire, theft or ransomware on this machine does not take the backups too.</p>
        <label className="field"><span>Share on another machine</span><input value={f.offsiteDir} onChange={(e) => setF({ ...f, offsiteDir: e.target.value })} placeholder="\\nas01\PilotBinderBackups" />
          <span className="hint">The service reaches it as this computer's account ({st.machine.platform === 'win32' ? `DOMAIN\\${st.machine.hostname.toUpperCase()}$` : st.machine.user}): give that account write access on the share.</span></label>
        <label className="check"><input type="checkbox" checked={f.appendOnly} onChange={(e) => setF({ ...f, appendOnly: e.target.checked })} /><span>Append-only: this server may add backups there but never delete or change them (give it write but not delete rights). Ransomware on this server then cannot wipe them.</span></label>
        <div><button className="btn small" disabled={busy || !f.offsiteDir} onClick={() => void test('offsite')}>Test</button></div>
        <Result r={res.offsite ?? (b?.tested?.offsite as Probe | undefined)} />
        {sp && <>
          <label className="field"><span>And/or a folder in SharePoint</span><input value={f.spFolder} onChange={(e) => setF({ ...f, spFolder: e.target.value })} placeholder="Pilot Binder Backups" /><span className="hint">In the same library as the binders, outside the binder folder. Encrypted; only this server can read it.</span></label>
          <div><button className="btn small" disabled={busy || !f.spFolder} onClick={() => void test('sharepoint')}>Test</button></div>
          <Result r={res.sharepoint ?? (b?.tested?.sharepoint as Probe | undefined)} />
        </>}
      </div>
      <Err err={err} />
      <div><button className="btn primary" disabled={busy || !f.dir} onClick={async () => { if (await save()) next(); }}>Save and continue</button></div>
    </section>
  );
}

// --- 8 ---------------------------------------------------------------------------------------------------------------

function Access({ st, reload, next }: StepProps) {
  const a = st.answers.access;
  const url = st.answers.company?.publicUrl ?? st.defaults.company.publicUrl;
  const port = st.answers.company?.port ?? st.defaults.company.port;
  const internal = `https://${st.machine.fqdn}:${port}/`;
  const [mode, setMode] = useState<'appproxy' | 'vpn' | 'later'>(a?.mode ?? 'appproxy');
  const microsoft = st.answers.m365?.mode !== 'off' && !!st.answers.m365?.useSignIn;
  const [signIn, setSignIn] = useState<'microsoft' | 'both'>(a?.signIn ?? 'both');
  const [signUrl, setSignUrl] = useState(a?.signUrl ?? '');
  const [signPort, setSignPort] = useState(a?.signPort ?? port + 1);
  const signInternal = `https://${st.machine.fqdn}:${signPort}/`;
  const accessBody = () => ({ mode, signIn: microsoft ? signIn : undefined, signUrl: mode === 'appproxy' ? signUrl.trim() : '', signPort: mode === 'appproxy' && signUrl.trim() ? signPort : undefined });
  const [av, setAv] = useState<'defender' | 'off'>(st.answers.av?.mode ?? st.defaults.av);
  const [res, setRes] = useState<Probe | null>(a?.test ?? null);
  const [avRes, setAvRes] = useState<Probe | null>(null);
  const { busy, err, run } = useAction();
  return (
    <section className="card col">
      <Head title="Outside access">How pilots reach the binder from their phones away from the office.</Head>
      <div className="col" style={{ gap: 8 }}>
        <label className="check"><input type="radio" checked={mode === 'appproxy'} onChange={() => setMode('appproxy')} /><span><b>Microsoft Entra application proxy (recommended)</b><span className="tiny muted" style={{ display: 'block' }}>No firewall opening: a small Microsoft connector inside the network makes outbound connections only, and Microsoft checks sign-in and MFA before anyone reaches this server. Needs Entra ID P1 or P2.</span></span></label>
        <label className="check"><input type="radio" checked={mode === 'vpn'} onChange={() => setMode('vpn')} /><span><b>Company VPN only</b><span className="tiny muted" style={{ display: 'block' }}>Publish the address on the internal DNS only.</span></span></label>
        <label className="check"><input type="radio" checked={mode === 'later'} onChange={() => setMode('later')} /><span><b>Decide later</b></span></label>
      </div>
      {mode === 'appproxy' && <div className="setup-box col">
        <h3>In the Entra admin centre</h3>
        <ol className="small" style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 6 }}>
          <li>Global Secure Access › Connect › Connectors: download the private network connector and install it on a server inside the network (this one is fine).</li>
          <li>Enterprise applications › New application › Add an on-premises application, with:
            <table className="list" style={{ marginTop: 6 }}><tbody>
              <tr><td>Internal URL</td><td><code>{internal}</code></td><td><Copy text={internal} /></td></tr>
              <tr><td>External URL</td><td><code>{url}/</code></td><td><Copy text={`${url}/`} /></td></tr>
              <tr><td>Pre-authentication</td><td>Microsoft Entra ID</td><td /></tr>
              <tr><td>Translate URLs in headers</td><td>Yes</td><td /></tr>
              <tr><td>Validate backend TLS certificate</td><td>{st.answers.tls?.kind === 'selfsigned' || !st.answers.tls ? 'No, until the company certificate is in place (step 4)' : 'Yes'}</td><td /></tr>
            </tbody></table></li>
          <li>Users and groups: assign the Flight Ops and pilot groups. Apply the company's Conditional Access (MFA).</li>
          <li>For a custom domain, upload the same certificate as step 4 and add the CNAME Entra shows.</li>
        </ol>
        <h3>People without a company Microsoft account</h3>
        <p className="small" style={{ margin: 0 }}>Microsoft asks for a company account before anyone reaches the binder. Two kinds of people do not have one:</p>
        <ul className="small" style={{ margin: 0, paddingLeft: 20, display: 'grid', gap: 6 }}>
          <li><b>A Transport Canada inspector, or a pilot without a company account:</b> invite them as a guest in Entra (Users › New user › Invite external user) with their own email, and add them to a group assigned above. Microsoft emails them a code to sign in; no licence is needed. Then add them in the binder with the same email.</li>
          <li><b>An outside examiner signing a check form</b> from an emailed link: give the signing links their own address, published with no Microsoft sign-in in front. It answers signing links only, nothing else of the binder.</li>
        </ul>
        <label className="field"><span>Signing address (leave empty to skip; outside examiners then sign in person on a staff tablet)</span><input value={signUrl} placeholder={signExample(url)} onChange={(e) => setSignUrl(e.target.value)} /></label>
        {signUrl.trim() && <>
          <label className="field" style={{ maxWidth: 200 }}><span>Port on this server for it</span><input type="number" min={1} max={65535} value={signPort} onChange={(e) => setSignPort(Number(e.target.value))} /></label>
          <p className="small" style={{ margin: 0 }}>In Entra, add a <b>second</b> on-premises application, <b>Pilot Binder signing</b>, with:</p>
          <table className="list"><tbody>
            <tr><td>Internal URL</td><td><code>{signInternal}</code></td><td><Copy text={signInternal} /></td></tr>
            <tr><td>External URL</td><td><code>{signUrl.trim().replace(/\/+$/, '')}/</code></td><td><Copy text={`${signUrl.trim().replace(/\/+$/, '')}/`} /></td></tr>
            <tr><td>Pre-authentication</td><td><b>Passthrough</b> (examiners have no company account)</td><td /></tr>
            <tr><td>Users and groups</td><td>None needed</td><td /></tr>
          </tbody></table>
          <p className="tiny muted" style={{ margin: 0 }}>If the connector runs on another server, open the port here: <code>{`New-NetFirewallRule -Name PilotBinder-Signing -DisplayName "Pilot Binder signing (${signPort})" -Direction Inbound -Protocol TCP -LocalPort ${signPort} -Action Allow -Profile Domain`}</code>. Server health tests the address after Finish.</p>
        </>}
      </div>}
      {microsoft && <div className="setup-box col">
        <h3>How people sign in</h3>
        <label className="check"><input type="radio" checked={signIn === 'microsoft'} onChange={() => setSignIn('microsoft')} /><span><b>Company Microsoft account only</b><span className="tiny muted" style={{ display: 'block' }}>Best when every pilot and staff member has a company account (or a guest account, above). People sign in once, with Microsoft's own two-step sign-in, and there are no binder passwords to set, forget or reset. You, the administrator, also sign in with Microsoft.</span></span></label>
        <label className="check"><input type="radio" checked={signIn === 'both'} onChange={() => setSignIn('both')} /><span><b>Microsoft account, or an email and binder password</b><span className="tiny muted" style={{ display: 'block' }}>For when some people have no Microsoft account. With the application proxy in front, people with a password sign in to Microsoft first and then to the binder.</span></span></label>
      </div>}
      {mode !== 'later' && <div className="row"><button className="btn small" disabled={busy} onClick={async () => { if (!(await run(() => api.put('/setup/access', accessBody())))) return; const r = await run(() => api.post<Probe>('/setup/access/test')); if (r) setRes(r); }}>Test {url} from this server</button></div>}
      <Result r={res} />
      <hr style={{ border: 0, borderTop: '1px solid var(--line)', width: '100%' }} />
      <Head title="Virus scan of uploads" />
      <label className="check"><input type="radio" checked={av === 'defender'} onChange={() => setAv('defender')} disabled={!st.defenderAvailable} /><span><b>Microsoft Defender (recommended)</b><span className="tiny muted" style={{ display: 'block' }}>{st.defenderAvailable ? 'Every upload is scanned on this server before it is accepted.' : 'Microsoft Defender was not found on this server.'}</span></span></label>
      <label className="check"><input type="radio" checked={av === 'off'} onChange={() => setAv('off')} /><span><b>Off</b></span></label>
      {av === 'defender' && <div className="row"><button className="btn small" disabled={busy} onClick={async () => { if (!(await run(() => api.put('/setup/av', { mode: av })))) return; const r = await run(() => api.post<Probe>('/setup/av/test')); if (r) setAvRes(r); }}>Test the scanner as the service</button></div>}
      <Result r={avRes} />
      <Err err={err} />
      <div><button className="btn primary" disabled={busy} onClick={async () => { if (await run(async () => { await api.put('/setup/access', accessBody()); return api.put('/setup/av', { mode: av }); })) { await reload(); next(); } }}>Save and continue</button></div>
    </section>
  );
}

/** https://binder.example.ca -> https://sign.example.ca, as an example for the signing address. */
function signExample(publicUrl: string) {
  try { const h = new URL(publicUrl).hostname.split('.'); return `https://sign.${h.length > 2 ? h.slice(1).join('.') : h.join('.')}`; } catch { return 'https://sign.example.ca'; }
}

// --- 9 ---------------------------------------------------------------------------------------------------------------

interface Review { env: Record<string, string>; secrets: string[]; problems: { step: StepId; level: 'stop' | 'warn'; text: string }[] }
function Finish({ go, onFinished }: StepProps & { go: (s: StepId) => void; onFinished: (f: { publicUrl: string; port: number }) => void }) {
  const [r, setR] = useState<Review | null>(null);
  const [show, setShow] = useState(false);
  const { busy, err, run } = useAction();
  useEffect(() => { void api.get<Review>('/setup/review').then(setR); }, []);
  if (!r) return <Loading />;
  const stops = r.problems.filter((p) => p.level === 'stop');
  const warns = r.problems.filter((p) => p.level === 'warn');
  const label = (id: StepId) => STEPS.find(([s]) => s === id)?.[1] ?? id;
  return (
    <section className="card col">
      <Head title="Check and finish">Finish saves the settings and starts Pilot Binder with them. You can run the setup again later to change anything.</Head>
      {stops.length === 0 && warns.length === 0 && <div className="flash ok">✓ Everything is set up and tested.</div>}
      {stops.map((p, i) => <div key={i} className="flash err"><span>✗ {p.text}</span><button className="btn link" onClick={() => go(p.step)}>{label(p.step)}</button></div>)}
      {warns.map((p, i) => <div key={i} className="flash warn"><span>⚠ {p.text}</span><button className="btn link" onClick={() => go(p.step)}>{label(p.step)}</button></div>)}
      <button className="btn link small" onClick={() => setShow(!show)} style={{ alignSelf: 'flex-start' }}>{show ? 'Hide' : 'Show'} the settings file that will be written</button>
      {show && <pre className="setup-pre">{Object.entries(r.env).map(([k, v]) => `${k}=${v}`).join('\n')}{r.secrets.length ? `\n\n# Encrypted in secrets.pbe (not shown): ${r.secrets.join(', ')}` : ''}</pre>}
      <Err err={err} />
      <div><button className="btn primary" disabled={busy || stops.length > 0} onClick={async () => { const f = await run(() => api.post<{ publicUrl: string; port: number }>('/setup/finish')); if (f) onFinished(f); }}>{warns.length ? 'Finish anyway' : 'Finish'}</button></div>
    </section>
  );
}

function Starting({ port }: { publicUrl: string; port: number }) {
  const [up, setUp] = useState(false);
  const [late, setLate] = useState(false);
  const here = `${location.protocol}//${location.hostname}${port === 443 ? '' : `:${port}`}`;
  useEffect(() => {
    let stop = false;
    const t0 = Date.now();
    const tick = async () => {
      if (stop) return;
      try { const r = await fetch(`${here}/healthz`, { cache: 'no-store' }); const j = await r.json(); if (j.ok && !j.setup) { setUp(true); return; } } catch { /* not up yet */ }
      if (Date.now() - t0 > 60_000) setLate(true);
      setTimeout(() => void tick(), 1500);
    };
    void tick();
    return () => { stop = true; };
  }, [here]);
  return (
    <div className="card col">
      <h1>{up ? 'Pilot Binder is running' : 'Starting Pilot Binder…'}</h1>
      {!up && <p className="small">Saving the settings and starting with them. If the certificate changed, the browser may ask about it again.</p>}
      {late && !up && <div className="flash warn">This is taking longer than it should. On the server, look at the newest file in the logs folder (data\logs), or open the Windows Services console and check that "Pilot Binder" is running.</div>}
      {up && <>
        <p>Sign in as the administrator from step 2. Then open <b>Server health</b> at the bottom of the menu: it checks every part of the install with real tests.</p>
        <div className="row"><a className="btn primary" href={`${here}/`}>Sign in</a></div>
        <p className="small muted">Next for Flight Ops: Import spreadsheet (the Training Master), then Users and access.</p>
      </>}
    </div>
  );
}

export const isSetupPath = (p: string) => p === '/setup' || p.startsWith('/setup?') || p.startsWith('/setup/');
export { ApiError };
