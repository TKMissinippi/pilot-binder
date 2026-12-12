// Check forms with no signal, on screen:
//  - OfflineForms: the page (Offline forms, in the menu) where an examiner saves forms and pilots on their iPad before
//    going where there is no signal, and sees and sends the forms they signed there;
//  - OfflineApp: what the app shows when it opens with no connection to the office and the iPad holds a kit;
//  - OutboxBanner: on every page once back online, what still waits to send, sent at once when the kit is unlocked.
import { useEffect, useMemo, useState } from 'react';
import { api, type Me } from '../api';
import { navigate, usePath } from '../router';
import type { Binder, FormTemplate, PilotRow } from '../types';
import { Loading, errText, fmt, fmtTime, useAction, useLoad } from '../ui';
import { openPdf } from '../pdf';
import { CheckForm } from '../admin/CheckForm';
import { flushOutbox, type Sent } from './outbox';
import { ImportError, holdImport, readFilled } from './importPdf';
import { appStored } from './stored';
import {
  KIT_DAYS, PIN_RE, dropKit, isUnlocked, lock, meta, onVaultChange, outboxCount, pdfData, readKit, readOutbox, removeFromOutbox, saveKit, unlock,
  type Kit, type Meta, type OutboxEntry,
} from './vault';

/** Re-reads whenever the kit or the outbox changes. */
function useVault(userId?: number) {
  const [state, setState] = useState<{ meta: Meta | null; count: { total: number; mine: number }; unlocked: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => { void Promise.all([meta(), outboxCount(userId)]).then(([m, c]) => { if (live) setState({ meta: m, count: c, unlocked: isUnlocked(m?.userId) }); }); };
    read();
    const off = onVaultChange(read);
    return () => { live = false; off(); };
  }, [userId]);
  return state;
}

function PinUnlock({ m, what }: { m: Meta; what: string }) {
  const [pin, setPin] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function go(e: React.FormEvent) {
    e.preventDefault(); setBusy(true); setErr(null);
    const r = await unlock(pin).catch((x) => ({ ok: false as const, left: 0, wiped: false, msg: errText(x) }));
    setBusy(false); setPin('');
    if (r.ok) return;
    if ('waitUntil' in r && r.waitUntil) setErr(`Too many wrong PINs. Try again after ${fmtTime(r.waitUntil)}.`);
    else if ('msg' in r) setErr(r.msg);
    else setErr(r.wiped ? `Too many wrong PINs: the saved forms and pilots were removed from this iPad.${m.kit ? '' : ' Forms waiting to send are kept.'}` : `That is not the offline PIN. ${r.left} ${r.left === 1 ? 'try' : 'tries'} left.`);
  }
  return (
    <form className="card col" onSubmit={go} style={{ maxWidth: 420 }}>
      <b>Offline PIN for {m.userName}</b>
      <span className="small muted">{what}</span>
      <label className="field"><span>PIN</span>
        <input type="password" inputMode="numeric" autoComplete="off" pattern="\d*" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} aria-label="Offline PIN" autoFocus /></label>
      {err && <div className="flash err" role="alert">{err}</div>}
      <div className="row"><button className="btn primary" disabled={busy || pin.length < 6}>{busy ? 'Checking…' : 'Unlock'}</button></div>
    </form>
  );
}

/** The forms signed offline that still wait to send. */
function OutboxList({ online }: { online: boolean }) {
  const [list, setList] = useState<(OutboxEntry & { savedAt: string })[] | null>(null);
  useEffect(() => { const read = () => { void readOutbox().then(setList); }; read(); return onVaultChange(read); }, []);
  const [drop, setDrop] = useState<string | null>(null);
  if (!list?.length) return null;
  return (
    <section className="card col" aria-label="Waiting to send">
      <b>Waiting to send ({list.length})</b>
      <span className="small muted">{online ? 'Each one is filed as it reaches the office.' : 'Signed and locked on this iPad. They send themselves when there is signal and you are signed in.'}</span>
      <ul className="col" style={{ gap: 8, margin: 0, padding: 0, listStyle: 'none' }}>
        {list.map((e) => (
          <li key={e.body.clientId} className="col" style={{ gap: 4, borderTop: '1px solid var(--line, #E3E7EC)', paddingTop: 8 }} data-testid="outbox-row">
            <span><b>{e.form}</b> for {e.pilot}</span>
            <span className="small muted">Signed {fmtTime(e.body.filledAt)}</span>
            {e.error && <span className="small" style={{ color: 'var(--bad)' }} role="alert">The office did not take it: {e.error}</span>}
            {e.error && (drop === e.body.clientId
              ? <span className="row small">Remove it? The signed answers are lost: fill in a new form or use paper.
                  <button className="btn small" onClick={() => { void removeFromOutbox(e.body.clientId); setDrop(null); }}>Remove</button>
                  <button className="btn link small" onClick={() => setDrop(null)}>Keep it</button></span>
              : <button className="btn link small" style={{ alignSelf: 'flex-start' }} onClick={() => setDrop(e.body.clientId)}>Remove from this iPad…</button>)}
          </li>
        ))}
      </ul>
    </section>
  );
}

function SentList({ sent }: { sent: Sent[] }) {
  if (!sent.length) return null;
  return (
    <div className="flash ok" role="status" data-testid="outbox-sent" style={{ display: 'block' }}>
      <b>{sent.length === 1 ? '1 check form' : `${sent.length} check forms`} filled offline {sent.length === 1 ? 'was' : 'were'} sent.</b>
      <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>{sent.map((s, i) => <li key={i}>{s.form} for {s.pilot}: {s.text}</li>)}</ul>
    </div>
  );
}

// ---------- Online: the Offline forms page ----------
export function OfflineForms({ me }: { me: Me }) {
  const v = useVault(me.id);
  const [sent, setSent] = useState<Sent[]>([]);
  const [sendErr, setSendErr] = useState<string | null>(null);
  const send = async () => { setSendErr(null); const r = await flushOutbox(); setSent((s) => [...s, ...r.sent]); if (r.stopped) setSendErr(r.stopped); };
  useEffect(() => { if (v?.unlocked && v.count.mine) void send(); }, [v?.unlocked, v?.count.mine]);
  if (!v) return <Loading />;
  const mine = v.meta?.userId === me.id ? v.meta : null;
  const other = v.meta && v.meta.userId !== me.id ? v.meta : null;
  return (
    <>
      <h1>Offline forms</h1>
      <p className="muted" style={{ maxWidth: 720 }}>Going somewhere with no signal, like a hangar or an outstation? Save the check forms and pilots you'll need on this iPad first.
        You can then fill in and sign those forms with no connection. Each signed form waits on the iPad and sends itself to the office when there's signal again, then goes to the approval queue as usual.</p>
      <PdfWay />
      <SentList sent={sent} />
      {sendErr && v.count.mine > 0 && <div className="flash err">{sendErr}</div>}
      {mine && v.count.mine > 0 && !v.unlocked && <PinUnlock m={mine} what={`${v.count.mine === 1 ? '1 check form' : `${v.count.mine} check forms`} you filled in offline ${v.count.mine === 1 ? 'is' : 'are'} waiting to send. Enter your offline PIN to send ${v.count.mine === 1 ? 'it' : 'them'}.`} />}
      {mine && v.unlocked && <OutboxList online />}
      {other && <div className="flash err">This iPad holds offline forms for {other.userName}{v.count.total ? `, with ${v.count.total} signed ${v.count.total === 1 ? 'form' : 'forms'} still waiting to send. ${other.userName} must sign in here to send ${v.count.total === 1 ? 'it' : 'them'} before you can save yours.` : '. Saving yours replaces them.'}</div>}
      {mine?.kit && <section className="card col" aria-label="Saved on this iPad">
        <b>Saved on this iPad</b>
        <span>{mine.kit.forms === 1 ? '1 form' : `${mine.kit.forms} forms`} for {mine.kit.pilots === 1 ? '1 pilot' : `${mine.kit.pilots} pilots`} (saved {fmtTime(mine.kit.issuedAt)}). They're removed on {fmt(mine.kit.expiresAt.slice(0, 10))}, or when you press Sign out.</span>
        <div className="row"><button className="btn" onClick={() => { void dropKit(); }}>Remove from this iPad</button></div>
      </section>}
      {!(other && v.count.total) && <Download me={me} hasPin={!!mine} unlocked={v.unlocked} />}
    </>
  );
}

/** The other way, which needs nothing kept on this iPad: a PDF of the form, filled in in any PDF app, imported later. */
function PdfWay() {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  async function go(f: File) {
    setBusy(true); setErr(null);
    try { const r = await readFilled(f); holdImport(f); navigate(`/pilots/${r.meta.p}/check`); }
    catch (e) { setErr(e instanceof ImportError ? e.message : errText(e)); }
    finally { setBusy(false); }
  }
  return (
    <section className="card col" aria-label="Fill in a PDF instead">
      <b>Or fill in a PDF, with any app</b>
      <ol className="small" style={{ margin: 0, paddingLeft: 18 }}>
        <li>With signal: open the pilot's binder, <b>Check form</b>, pick the form and press <b>Download to fill in with no signal</b>. The pilot's details are already filled in.</li>
        <li>Anywhere: fill it in and sign it in Adobe Acrobat Reader or the Files app, and save it.</li>
        <li>Back with signal: import it here or on the pilot's check form page. The answers and signatures are read back in and checked before anything is filed.</li>
      </ol>
      {err && <div className="flash err" role="alert">{err}</div>}
      <label className="btn small" style={{ alignSelf: 'flex-start' }}>{busy ? 'Reading…' : 'Import a filled-in PDF'}
        <input type="file" accept="application/pdf,.pdf" aria-label="Import a filled-in PDF" style={{ position: 'absolute', width: 1, height: 1, opacity: 0 }} disabled={busy}
          onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void go(f); }} /></label>
    </section>
  );
}

const trim = (b: Binder): Binder => ({
  id: b.id, name: b.name, status: b.status,
  sections: b.sections.map((s) => ({ id: s.id, num: s.num, name: s.name, items: s.items.filter((i) => i.assignment === 'active').map((i) => ({ itemId: i.itemId, name: i.name, status: i.status, assignment: i.assignment })) })),
}) as unknown as Binder;

/** Opens each page once, so the files the form page needs to draw a PDF are kept by the browser for later. */
async function warm(data: ArrayBuffer) {
  const doc = await openPdf(data);
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const vp = page.getViewport({ scale: 0.2 });
    const c = document.createElement('canvas'); c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
    await page.render({ canvasContext: c.getContext('2d')!, viewport: vp, canvas: c } as any).promise;
  }
  await doc.loadingTask.destroy();
}

function Download({ me, hasPin, unlocked }: { me: Me; hasPin: boolean; unlocked: boolean }) {
  const t = useLoad(() => api.get<{ grades: string[]; templates: FormTemplate[] }>('/forms/templates'));
  const p = useLoad(() => api.get<PilotRow[]>('/pilots?status=active'));
  const [forms, setForms] = useState<Set<number> | null>(null);
  const [pilots, setPilots] = useState<Set<number>>(new Set());
  const [q, setQ] = useState('');
  const [pin, setPin] = useState(''); const [pin2, setPin2] = useState('');
  const [step, setStep] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const { busy, err, run } = useAction();
  // Is the app itself stored on this iPad (so it opens with no signal)? Checked for a while: the first visit stores it.
  const [stored, setStored] = useState<boolean | null>(null);
  useEffect(() => { let live = true; void appStored(30_000).then((ok) => { if (live) setStored(ok); }); return () => { live = false; }; }, []);
  const chosenForms = forms ?? new Set(t.data?.templates.map((x) => x.id) ?? []);
  const list = useMemo(() => (p.data ?? []).filter((x) => x.user_id !== me.id && x.name.toLowerCase().includes(q.trim().toLowerCase())), [p.data, q, me.id]);
  if (!t.data || !p.data) return <Loading error={t.error ?? p.error} />;
  if (!t.data.templates.length) return <div className="card muted">There are no check forms you can start. Forms are published under Admin tools, Check form templates.</div>;
  const needPin = !(hasPin && unlocked);
  const pinOk = hasPin ? needPin ? pin.length >= 6 : true : PIN_RE.test(pin) && pin === pin2;
  const toggle = (s: Set<number>, id: number) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; };

  async function save() {
    setDone(null);
    const ok = await run(async () => {
      const templateIds = [...chosenForms], pilotIds = [...pilots];
      setStep('Getting the forms…');
      const tl = await api.get<{ grades: string[]; templates: FormTemplate[] }>('/forms/templates');
      const templates = tl.templates.filter((x) => templateIds.includes(x.id));
      const k = await api.post<{ issuedAt: string; prefill: Kit['prefill'] }>('/forms/offline-kit', { pilotIds, templateIds });
      const kp: Kit['pilots'] = [];
      for (const [i, id] of pilotIds.entries()) {
        setStep(`Getting the pilots (${i + 1} of ${pilotIds.length})…`);
        const b = await api.get<Binder>(`/pilots/${id}`);
        kp.push({ id, name: b.name, binder: trim(b) });
      }
      const pdfs: { templateId: number; version: number; data: ArrayBuffer }[] = [];
      for (const [i, x] of templates.filter((x) => x.fromPdf).entries()) {
        setStep(`Getting the blank forms (${i + 1} of ${templates.filter((y) => y.fromPdf).length})…`);
        const r = await fetch(`/api/forms/templates/${x.id}/blank?version=${x.version}`, { credentials: 'same-origin' });
        if (!r.ok) throw new Error(`The blank ${x.name} could not be fetched (${r.status}).`);
        const data = await r.arrayBuffer();
        await warm(data).catch(() => {});
        pdfs.push({ templateId: x.id, version: x.version, data });
      }
      setStep('Saving on this iPad…');
      await saveKit({ me, issuedAt: k.issuedAt, grades: tl.grades, templates, pilots: kp, prefill: k.prefill }, pdfs, pin);
      return true;
    });
    setStep(null); setPin(''); setPin2('');
    if (!ok) return;
    const ready = await appStored(10_000);
    setStored(ready);
    setDone(ready ? 'Saved, and this iPad is ready. With no signal, open the binder on this iPad as usual and it shows these forms, unlocked with your PIN.'
      : 'The forms are saved, but the app itself is not stored on this iPad yet, so it may not open with no signal. Before you leave, follow the note above.');
  }

  return (
    <section className="card col" aria-label="Save forms on this iPad">
      <b>{hasPin ? 'Save again (replaces what is saved)' : 'Save forms on this iPad'}</b>
      {stored === false && <div className="flash err small" role="alert" data-testid="app-not-stored">The app itself is not stored on this iPad yet, so it would not open with no signal. Stay on this page with signal for a minute, then reload it. If this note is still here, use the PDF way above.</div>}
      {stored && <span className="small muted" data-testid="app-stored">This iPad is ready: the app is stored on it and opens with no signal. If you open PTR from its Home Screen icon, save the forms from there too: the icon and Safari each keep their own.</span>}
      <fieldset className="col" style={{ border: 0, padding: 0, margin: 0, gap: 6 }}>
        <legend className="small"><b>Forms</b></legend>
        {t.data.templates.map((x) => <label key={x.id} className="check"><input type="checkbox" checked={chosenForms.has(x.id)} onChange={() => setForms(toggle(chosenForms, x.id))} />{x.name} <span className="muted small">version {x.version}</span></label>)}
      </fieldset>
      <fieldset className="col" style={{ border: 0, padding: 0, margin: 0, gap: 6 }}>
        <legend className="small"><b>Pilots</b> {pilots.size > 0 && <span className="muted">({pilots.size} chosen)</span>}</legend>
        <input type="search" placeholder="Find a pilot" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Find a pilot" style={{ maxWidth: 320 }} />
        <div className="col" style={{ gap: 4, maxHeight: 280, overflow: 'auto' }}>
          {list.map((x) => <label key={x.id} className="check"><input type="checkbox" checked={pilots.has(x.id)} onChange={() => setPilots(toggle(pilots, x.id))} />{x.name}</label>)}
          {!list.length && <span className="small muted">No pilot found.</span>}
        </div>
      </fieldset>
      {needPin && <div className="split">
        <label className="field"><span>{hasPin ? 'Your offline PIN' : 'Choose an offline PIN (6 digits or more)'}</span>
          <input type="password" inputMode="numeric" autoComplete="new-password" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} aria-label="Offline PIN" /></label>
        {!hasPin && <label className="field"><span>The PIN again</span>
          <input type="password" inputMode="numeric" autoComplete="new-password" value={pin2} onChange={(e) => setPin2(e.target.value.replace(/\D/g, ''))} aria-label="Offline PIN again" />
          {pin2.length >= pin.length && pin2 !== pin && <span className="small" style={{ color: 'var(--bad)' }}>The two PINs are not the same.</span>}</label>}
      </div>}
      <span className="small muted">The PIN locks what's saved here, and the forms you sign, so nobody else can open them on this iPad. It's only for this iPad and isn't your password.
        After {KIT_DAYS} days, or when you press Sign out, the saved forms and pilots are removed. Signed forms waiting to send are never removed on their own.</span>
      {err && <div className="flash err" role="alert">{err}</div>}
      {done && <div className="flash ok" role="status" data-testid="kit-saved">{done}</div>}
      <div className="row">
        <button className="btn primary" disabled={busy || !chosenForms.size || !pilots.size || !pinOk} onClick={save}>{busy ? step ?? 'Saving…' : `Save ${chosenForms.size === 1 ? '1 form' : `${chosenForms.size} forms`} for ${pilots.size === 1 ? '1 pilot' : `${pilots.size} pilots`}`}</button>
      </div>
    </section>
  );
}

// ---------- Online: every page ----------
/** Forms filled offline that still wait: sent at once when the kit is unlocked in this tab, otherwise a link to send them. */
export function OutboxBanner({ me }: { me: Me }) {
  const v = useVault(me.id);
  const path = usePath();
  const [sent, setSent] = useState<Sent[]>([]);
  useEffect(() => { if (v?.unlocked && v.count.mine) void flushOutbox().then((r) => setSent((s) => [...s, ...r.sent])); }, [v?.unlocked, v?.count.mine]);
  if (path.startsWith('/offline')) return null;
  return (
    <>
      <SentList sent={sent} />
      {v && v.count.mine > 0 && !v.unlocked && <div className="flash err" data-testid="outbox-banner">
        {v.count.mine === 1 ? '1 check form' : `${v.count.mine} check forms`} you filled in offline {v.count.mine === 1 ? 'is' : 'are'} still on this iPad. <button className="btn link" onClick={() => navigate('/offline')}>Send {v.count.mine === 1 ? 'it' : 'them'} now</button>
      </div>}
    </>
  );
}

// ---------- No connection ----------
/** The app opened with no connection to the office, on an iPad that holds a kit: the saved forms, and nothing else. */
export function OfflineApp({ retrying, onRetry }: { retrying: boolean; onRetry: () => void }) {
  const v = useVault();
  const path = usePath();
  const [kit, setKit] = useState<{ kit: Kit; pdfs: Record<string, ArrayBuffer> } | null>(null);
  useEffect(() => {
    if (!v?.unlocked || !v.meta?.kit) { setKit(null); return; }
    let live = true;
    void (async () => {
      const k = await readKit();
      if (!k) return;
      const pdfs: Record<string, ArrayBuffer> = {};
      for (const x of k.templates.filter((y) => y.fromPdf)) { const d = await pdfData(x.id, x.version); if (d) pdfs[`${x.id}@${x.version}`] = d; }
      if (live) setKit({ kit: k, pdfs });
    })();
    return () => { live = false; };
  }, [v?.unlocked, v?.meta?.kit?.issuedAt]);
  // Locks itself after the idle time the office set, like signing out does online.
  useEffect(() => {
    if (!kit) return;
    let last = Date.now();
    const bump = () => { last = Date.now(); };
    const evs = ['pointerdown', 'keydown', 'scroll', 'touchstart'];
    evs.forEach((e) => window.addEventListener(e, bump, { passive: true }));
    const mins = kit.kit.me.settings?.idleMinutes || 15;
    const t = window.setInterval(() => { if (Date.now() - last > mins * 60_000) lock(); }, 30_000);
    return () => { evs.forEach((e) => window.removeEventListener(e, bump)); window.clearInterval(t); };
  }, [kit]);

  const m = v?.meta;
  const pilotMatch = path.match(/^\/offline\/pilots\/(\d+)$/);
  return (
    <div className="offline-app col" style={{ maxWidth: 1100, margin: '0 auto', padding: 16, gap: 12 }}>
      <div className="flash err row" role="status" style={{ justifyContent: 'space-between', alignItems: 'center' }} data-testid="offline-bar">
        <span><b>No connection to the office.</b> {m?.kit ? 'You can fill in and sign the forms saved on this iPad.' : ''} Signed forms send themselves when the connection is back.</span>
        <button className="btn small" disabled={retrying} onClick={onRetry}>{retrying ? 'Trying…' : 'Try again'}</button>
      </div>
      {!v ? <Loading /> : !m ? <div className="card">Nothing is saved on this iPad for use with no signal.</div>
        : !v.unlocked ? <PinUnlock m={m} what={m.kit ? `${m.kit.forms === 1 ? '1 form' : `${m.kit.forms} forms`} for ${m.kit.pilots === 1 ? '1 pilot' : `${m.kit.pilots} pilots`}, saved until ${fmt(m.kit.expiresAt.slice(0, 10))}.` : 'The saved forms were removed. Signed forms are still waiting to send.'} />
        : pilotMatch && kit ? <CheckForm me={kit.kit.me} pilotId={Number(pilotMatch[1])} offline={kit} />
        : <>
          <OutboxList online={false} />
          {m.kit && !kit && <Loading />}
          {kit && <section className="card col" aria-label="Pilots">
            <b>Fill in a check form</b>
            <span className="small muted">Forms saved: {kit.kit.templates.map((x) => x.name).join(', ')}.</span>
            <ul className="col" style={{ gap: 6, margin: 0, padding: 0, listStyle: 'none' }}>
              {kit.kit.pilots.map((p) => <li key={p.id}><button className="btn" style={{ width: '100%', justifyContent: 'space-between' }} onClick={() => navigate(`/offline/pilots/${p.id}`)}><span>{p.name}</span><span aria-hidden="true">›</span></button></li>)}
            </ul>
          </section>}
          <div className="row"><button className="btn link" onClick={() => lock()}>Lock</button></div>
        </>}
    </div>
  );
}
