// Check forms with no signal, on screen:
//  - OfflineForms: the page (Offline forms, in the menu) where an examiner saves forms and pilots on their iPad before
//    going where there is no signal, and sees and sends the forms they signed there;
//  - OfflineApp: what the app shows when it opens with no connection to the office and the iPad holds a kit;
//  - OutboxBanner: on every page once back online, what still waits to send, sent at once when the kit is unlocked.
import { useEffect, useMemo, useState } from 'react';
import { api, type Me } from '../api';
import { navigate, usePath } from '../router';
import type { Binder, FormTemplate, PilotRow } from '../types';
import { Loading, errText, fmt, fmtDay, fmtTime, useAction, useLoad } from '../ui';
import { openPdf } from '../pdf';
import { CheckForm, type CheckDraft } from '../admin/CheckForm';
import { formDraft, listDrafts, onDraftsChange, type DraftMode } from './drafts';
import { flushOutbox, type Sent } from './outbox';
import { ImportError, holdImport, readFilled } from './importPdf';
import { appStored } from './stored';
import {
  KIT_DAYS, PIN_RE, dropKit, isUnlocked, lock, meta, onVaultChange, outboxCount, pdfData, readKit, readOutbox, removeFromOutbox, saveKit, unlock,
  kitKey, type Kit, type Meta, type OutboxEntry,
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
    <form className="card col off-pin" onSubmit={go}>
      <b>{what}</b>
      <div className="row">
        <input type="password" inputMode="numeric" autoComplete="off" pattern="\d*" placeholder={`PIN for ${m.userName}`} value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} aria-label="Offline PIN" autoFocus />
        <button className="btn primary" disabled={busy || pin.length < 6}>{busy ? 'Checking…' : 'Unlock'}</button>
      </div>
      {err && <div className="flash err" role="alert">{err}</div>}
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
      <div className="off-head"><b>Waiting to send</b><span className="badge b-due30">{list.length}</span><span className="small muted">{online ? 'Sending…' : 'Sends when you have signal'}</span></div>
      <ul className="off-rows">
        {list.map((e) => (
          <li key={e.body.clientId} data-testid="outbox-row">
            <span>{e.form} · {e.pilot} <span className="small muted">· signed {fmtTime(e.body.filledAt)}</span></span>
            {e.error && <span className="small" style={{ color: 'var(--bad)' }} role="alert">The office did not take it: {e.error}</span>}
            {e.error && (drop === e.body.clientId
              ? <span className="row small">Remove it? The signed answers are lost.
                  <button className="btn small" onClick={() => { void removeFromOutbox(e.body.clientId); setDrop(null); }}>Remove</button>
                  <button className="btn link small" onClick={() => setDrop(null)}>Keep it</button></span>
              : <button className="btn link small" onClick={() => setDrop(e.body.clientId)}>Remove…</button>)}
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
      <b>{sent.length === 1 ? '1 form' : `${sent.length} forms`} sent.</b>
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
  // Is the app itself stored on this iPad (so it opens with no signal)? Checked for a while: the first visit stores it.
  const [stored, setStored] = useState<boolean | null>(null);
  useEffect(() => { let live = true; void appStored(30_000).then((ok) => { if (live) setStored(ok); }); return () => { live = false; }; }, []);
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  if (!v) return <Loading />;
  const mine = v.meta?.userId === me.id ? v.meta : null;
  const other = v.meta && v.meta.userId !== me.id ? v.meta : null;
  const kit = mine?.kit;
  const blocked = !!(other && v.count.total);
  return (
    <div className="off col">
      <div className="off-title">
        <h1>Offline forms</h1>
        <span className={`badge ${stored ? 'b-ok' : stored === false ? 'b-expired' : 'b-grey'}`} data-testid={stored ? 'app-stored' : stored === false ? 'app-not-stored' : 'app-checking'}>{stored ? 'iPad ready' : stored === false ? 'iPad not ready' : 'Checking…'}</span>
      </div>
      {stored === false && <div className="flash err small" role="alert">Stay on this page with signal for a minute, then reload. Still not ready? Use a PDF, below.</div>}
      <SentList sent={sent} />
      {saved && <div className="flash ok" role="status" data-testid="kit-saved">Saved.{stored ? ' With no signal, open PTR and enter your PIN.' : ''}</div>}
      {sendErr && v.count.mine > 0 && <div className="flash err">{sendErr}</div>}
      {mine && v.count.mine > 0 && !v.unlocked && <PinUnlock m={mine} what={`${v.count.mine === 1 ? '1 form' : `${v.count.mine} forms`} waiting to send`} />}
      {mine && v.unlocked && <OutboxList online />}
      {other && <div className="flash err">{other.userName} has forms on this iPad{v.count.total ? `, ${v.count.total} not sent yet. ${other.userName} must sign in here and send first.` : '. Saving yours replaces them.'}</div>}
      {kit && <section className="card off-saved" aria-label="Saved on this iPad">
        <div><b>Saved on this iPad</b><div className="small muted">{kit.forms === 1 ? '1 form' : `${kit.forms} forms`} for {kit.pilots === 1 ? '1 pilot' : `${kit.pilots} pilots`} · until {fmtDay(kit.expiresAt)}</div></div>
        <div className="row">
          {!editing && <button className="btn small" onClick={() => { setEditing(true); setSaved(false); }}>Change</button>}
          <button className="btn small" onClick={() => { setSaved(false); void dropKit(); }}>Remove</button>
        </div>
      </section>}
      {!blocked && (!kit || editing) && <Download me={me} hasPin={!!mine} unlocked={v.unlocked} replacing={!!kit}
        onCancel={kit ? () => setEditing(false) : undefined}
        onSaved={async () => { const ready = await appStored(10_000); setStored(ready); setEditing(false); setSaved(true); }} />}
      <PdfWay />
    </div>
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
    <section className="card col off-pdf" aria-label="Fill in a PDF instead">
      <div className="off-saved">
        <div><b>Or use a PDF</b><div className="small muted">Fill it in with Acrobat or Files, then import it.</div></div>
        <label className="btn small">{busy ? 'Reading…' : 'Import PDF'}
          <input type="file" accept="application/pdf,.pdf" aria-label="Import a filled-in PDF" style={{ position: 'absolute', width: 1, height: 1, opacity: 0 }} disabled={busy}
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void go(f); }} /></label>
      </div>
      {err && <div className="flash err" role="alert">{err}</div>}
      <details className="small">
        <summary>How</summary>
        <ol>
          <li>With signal: pilot's binder, <b>Check form</b>, <b>Download PDF</b>.</li>
          <li>Fill in and sign in Acrobat or Files. Save.</li>
          <li>With signal again: <b>Import PDF</b>.</li>
        </ol>
      </details>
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

function Download({ me, hasPin, unlocked, replacing, onSaved, onCancel }: { me: Me; hasPin: boolean; unlocked: boolean; replacing: boolean; onSaved: () => Promise<void>; onCancel?: () => void }) {
  const t = useLoad(() => api.get<{ grades: string[]; templates: FormTemplate[] }>('/forms/templates'));
  const p = useLoad(() => api.get<PilotRow[]>('/pilots?status=active'));
  const [forms, setForms] = useState<Set<number> | null>(null);
  const [pilots, setPilots] = useState<Set<number>>(new Set());
  const [q, setQ] = useState('');
  const [pin, setPin] = useState(''); const [pin2, setPin2] = useState('');
  const [step, setStep] = useState<string | null>(null);
  const { busy, err, run } = useAction();
  const chosenForms = forms ?? new Set(t.data?.templates.map((x) => x.id) ?? []);
  const list = useMemo(() => (p.data ?? []).filter((x) => x.user_id !== me.id && x.name.toLowerCase().includes(q.trim().toLowerCase())), [p.data, q, me.id]);
  if (!t.data || !p.data) return <Loading error={t.error ?? p.error} />;
  if (!t.data.templates.length) return <div className="card muted">No check forms yet. They are published under Admin tools, Check form templates.</div>;
  const needPin = !(hasPin && unlocked);
  const pinOk = hasPin ? needPin ? pin.length >= 6 : true : PIN_RE.test(pin) && pin === pin2;
  const toggle = (s: Set<number>, id: number) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; };

  async function save() {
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
    if (ok) await onSaved();
  }

  return (
    <section className="card col" aria-label="Save forms on this iPad">
      <b>{replacing ? 'Change what is saved' : 'Save forms on this iPad'}</b>
      <fieldset className="off-set">
        <legend>Forms</legend>
        <div className="off-picks">
          {t.data.templates.map((x) => <label key={x.id} className="off-pick"><input type="checkbox" checked={chosenForms.has(x.id)} onChange={() => setForms(toggle(chosenForms, x.id))} />{x.name}</label>)}
        </div>
      </fieldset>
      <fieldset className="off-set">
        <legend>Pilots{pilots.size > 0 && ` (${pilots.size})`}</legend>
        <input type="search" placeholder="Find a pilot" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Find a pilot" />
        <div className="off-picks scroll">
          {list.map((x) => <label key={x.id} className="off-pick"><input type="checkbox" checked={pilots.has(x.id)} onChange={() => setPilots(toggle(pilots, x.id))} />{x.name}</label>)}
          {!list.length && <span className="small muted">No pilot found.</span>}
        </div>
      </fieldset>
      {needPin && <fieldset className="off-set">
        <legend>{hasPin ? 'Your PIN' : 'PIN (6 digits or more)'}</legend>
        <div className="row">
          <input type="password" inputMode="numeric" autoComplete="new-password" placeholder="PIN" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} aria-label="Offline PIN" />
          {!hasPin && <input type="password" inputMode="numeric" autoComplete="new-password" placeholder="PIN again" value={pin2} onChange={(e) => setPin2(e.target.value.replace(/\D/g, ''))} aria-label="Offline PIN again" />}
        </div>
        {!hasPin && pin2.length >= pin.length && pin2 !== pin && <span className="small" style={{ color: 'var(--bad)' }}>The PINs don't match.</span>}
        <span className="small muted">Locks the forms on this iPad. Removed after {KIT_DAYS} days or on Sign out.</span>
      </fieldset>}
      {err && <div className="flash err" role="alert">{err}</div>}
      <div className="row">
        <button className="btn primary" disabled={busy || !chosenForms.size || !pilots.size || !pinOk} onClick={save}>{busy ? step ?? 'Saving…' : `Save ${chosenForms.size === 1 ? '1 form' : `${chosenForms.size} forms`} for ${pilots.size === 1 ? '1 pilot' : `${pilots.size} pilots`}`}</button>
        {onCancel && <button className="btn link" disabled={busy} onClick={onCancel}>Cancel</button>}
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
        {v.count.mine === 1 ? '1 offline form' : `${v.count.mine} offline forms`} not sent yet. <button className="btn link" onClick={() => navigate('/offline')}>Send now</button>
      </div>}
    </>
  );
}

// ---------- Forms being filled in ----------
/** Check forms this person started on this device and has not signed yet (offline/drafts.ts): after the app was
 *  closed, the iPad turned off or the idle sign-out, they open again from here, as they were left. */
export function DraftBanner({ userId, mode }: { userId: number; mode: DraftMode }) {
  const path = usePath();
  const [rows, setRows] = useState<{ pilotId: number; savedAt: string; form: string; pilot: string }[]>([]);
  useEffect(() => {
    let live = true;
    const read = async () => {
      const list = await listDrafts(userId, mode);
      const key = mode === 'offline' ? kitKey() : null;
      const open = await Promise.all(list.map(async (d) => {
        const x = await formDraft<CheckDraft>(mode, userId, d.pilotId, key).load();
        return x ? { pilotId: d.pilotId, savedAt: d.savedAt, form: x.form, pilot: x.pilot } : null;
      }));
      if (live) setRows(open.filter((x) => !!x));
    };
    void read();
    // While a form is open it is saved after every change: read again once it is left, not on each save.
    const filling = /^\/(pilots\/\d+\/check|offline\/pilots\/\d+)$/.test(path);
    const off = onDraftsChange(() => { if (!filling) void read(); });
    return () => { live = false; off(); };
  }, [userId, mode, path]);
  const href = (pilotId: number) => (mode === 'offline' ? `/offline/pilots/${pilotId}` : `/pilots/${pilotId}/check`);
  const shown = rows.filter((r) => path !== href(r.pilotId));
  if (!shown.length) return null;
  return (
    <div className="col" style={{ gap: 6 }} data-testid="draft-banner">
      {shown.map((r) => (
        <div key={r.pilotId} className="flash warn" role="status">
          <span>Not signed yet: <b>{r.form}</b> for {r.pilot}, {fmtTime(r.savedAt)}</span>
          <button className="btn small" onClick={() => navigate(href(r.pilotId))}>Continue</button>
        </div>
      ))}
    </div>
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
    const mins = kit.kit.me.settings?.idleMinutes || 15;
    let last = Date.now();
    const check = () => { if (Date.now() - last > mins * 60_000) lock(); };
    // Checked before a touch counts, and as the page comes back into view: no timer runs while the iPad sleeps, so the
    // first tap after a night in a bag used to keep the forms open.
    const bump = () => { check(); last = Date.now(); };
    const evs = ['pointerdown', 'keydown', 'scroll', 'touchstart'];
    evs.forEach((e) => window.addEventListener(e, bump, { passive: true }));
    document.addEventListener('visibilitychange', check);
    const t = window.setInterval(check, 30_000);
    return () => { document.removeEventListener('visibilitychange', check); evs.forEach((e) => window.removeEventListener(e, bump)); window.clearInterval(t); };
  }, [kit]);

  const m = v?.meta;
  const pilotMatch = path.match(/^\/offline\/pilots\/(\d+)$/);
  return (
    <div className="offline-app off col" style={{ maxWidth: 760, margin: '0 auto', padding: 16 }}>
      <div className="flash warn off-bar" role="status" data-testid="offline-bar">
        <span><b>No signal.</b> Forms send when it's back.</span>
        <button className="btn small" disabled={retrying} onClick={onRetry}>{retrying ? 'Trying…' : 'Try again'}</button>
      </div>
      {!v ? <Loading /> : !m ? <div className="card">Nothing is saved on this iPad.</div>
        : !v.unlocked ? <PinUnlock m={m} what={m.kit ? `${m.kit.forms === 1 ? '1 form' : `${m.kit.forms} forms`} for ${m.kit.pilots === 1 ? '1 pilot' : `${m.kit.pilots} pilots`}` : 'Signed forms waiting to send'} />
        : pilotMatch && kit ? <CheckForm me={kit.kit.me} pilotId={Number(pilotMatch[1])} offline={kit} />
        : <>
          {kit && <DraftBanner userId={kit.kit.me.id} mode="offline" />}
          <OutboxList online={false} />
          {m.kit && !kit && <Loading />}
          {kit && <section className="card col" aria-label="Pilots">
            <div className="off-head"><b>Pick a pilot</b><span className="small muted">{kit.kit.templates.map((x) => x.name).join(', ')}</span></div>
            <ul className="off-rows">
              {kit.kit.pilots.map((p) => <li key={p.id}><button className="off-go" onClick={() => navigate(`/offline/pilots/${p.id}`)}><span>{p.name}</span><span aria-hidden="true">›</span></button></li>)}
            </ul>
          </section>}
          <div className="row"><button className="btn link" onClick={() => lock()}>Lock</button></div>
        </>}
    </div>
  );
}
