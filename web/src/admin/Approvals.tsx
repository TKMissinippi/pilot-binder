import { DocLink } from '../DocViewer';
import { useRef, useState } from 'react';
import { api, type Me } from '../api';
import { navigate } from '../router';
import { fmt, fmtTime, Flash, HowWorkedOut, Loading, useAction, useLoad } from '../ui';
import type { FormField } from '../types';
import { OFFICE_STEP, checkAnswers } from '../../../server/src/lib/formRules';
import { FormPage } from './FormPage';
import { FieldInput } from './CheckForm';

interface Pending {
  id: number; pilot_id: number; pilot: string; item_id: number; item: string; item_description?: string | null; section: string; rule: string; completed_on: string | null; expires_on: string | null; explanation: string | null; initialCourse?: boolean;
  version: number; replaces_id: number | null; document_id: number | null; note: string | null; override_reason: string | null; created_at: string; entered_by: string; entered_by_id: number;
  form_submission_id: number | null; source: string | null; current_expires_on: string | null; expires_now?: string | null; canApprove: boolean; canSeeDocument: boolean; text_state: 'pending' | 'done' | 'no_text' | 'failed' | null; document_mime?: string | null;
  read: { item: { name: string; matches: boolean } | null; expiry: { date: string; line: string; differs: boolean } | null; issued: { date: string; line: string; differs: boolean } | null } | null;
  /** A form with office boxes: filled in here before it is approved (the date and the approver's initials already). */
  office?: { fields: FormField[]; prefill: Record<string, string>; onPage: boolean } | null;
}
interface ProfileChange { id: number; pilot_id: number; pilot: string; field: string; from: unknown; to: unknown; requested_at: string; requested_by: string }

export function Approvals({ me }: { me: Me }) {
  const q = useLoad(() => api.get<Pending[]>('/approvals'));
  const pc = useLoad(() => (me.can.approveProfile ? api.get<ProfileChange[]>('/profile-changes') : Promise.resolve([])));
  const [selId, setSelId] = useState<number | null>(null);
  // What is typed belongs to the record it was typed for: it never carries over to another record, whether
  // another row is picked or the queue changes underneath (someone else decided the record shown).
  const [typed, setTyped] = useState<{ id: number | null; note: string; fixDate: string; back?: boolean; backErr?: boolean }>({ id: null, note: '', fixDate: '' });
  // Declining a personal-details change: which one, and the reason being typed for it.
  const [decline, setDecline] = useState<{ id: number; note: string; err?: boolean } | null>(null);
  const [checked, setChecked] = useState<number[]>([]);
  // The office boxes typed in, for the record they were typed for (like the note).
  const [office, setOffice] = useState<{ id: number; data: Record<string, unknown>; tried?: boolean; focus?: { key: string; n: number } } | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const { busy, err, run } = useAction();
  const detail = useRef<HTMLElement>(null);
  const backBox = useRef<HTMLDivElement>(null);
  if (!q.data) return <Loading error={q.error} />;
  const mine = q.data.filter((r) => r.canApprove);
  // Ticked rows that have since been approved or sent back no longer count.
  const ticked = checked.filter((id) => mine.some((r) => r.id === id));
  const others = q.data.filter((r) => !r.canApprove);
  const sel = q.data.find((r) => r.id === selId) ?? mine[0] ?? null;
  const mineNow = typed.id != null && typed.id === sel?.id;
  const note = mineNow ? typed.note : '';
  const fixDate = mineNow ? typed.fixDate : '';
  // Sending back: the reason is asked for in a box that opens where the button is.
  const back = mineNow && !!typed.back;
  const backErr = mineNow && !!typed.backErr;
  const setNote = (v: string) => setTyped({ id: sel?.id ?? null, note: v, fixDate, back, backErr: backErr && !v.trim() });
  const setFixDate = (v: string) => setTyped({ id: sel?.id ?? null, note, fixDate: v, back });
  const openBack = (text?: string) => setTyped({ id: sel?.id ?? null, note: text ?? note, fixDate, back: true });
  const officeData: Record<string, unknown> = sel?.office ? (office?.id === sel.id ? office.data : sel.office.prefill) : {};
  const officeProblems = sel?.office ? checkAnswers(sel.office.fields, officeData) : [];
  const patchOffice = (p: Record<string, unknown>) => sel && setOffice({ id: sel.id, data: { ...officeData, ...p }, tried: office?.id === sel.id && office.tried });

  function pick(id: number) {
    setSelId(id);
    // On a phone the record opens below the whole list: bring it into view when it is off the screen.
    requestAnimationFrame(() => {
      const el = detail.current;
      if (el && el.getBoundingClientRect().top > window.innerHeight - 160) el.scrollIntoView({ block: 'start', behavior: 'smooth' });
    });
  }
  async function decide(r: Pending, approve: boolean, fix?: { completedOn?: string; documentExpiry?: string }) {
    if (!approve && !note.trim()) {
      // Shown at the box itself: a message at the top of the page is off the screen on a phone.
      setTyped({ id: r.id, note, fixDate, back: true, backErr: true });
      requestAnimationFrame(() => backBox.current?.querySelector('textarea')?.focus());
      return;
    }
    // The office boxes must be right before it is approved: shown on the boxes themselves.
    if (approve && r.office && officeProblems.length) {
      setOffice({ id: r.id, data: officeData, tried: true, focus: { key: officeProblems[0].key, n: Date.now() } });
      return;
    }
    const sender = r.entered_by === r.pilot ? r.pilot : r.entered_by;
    const ok = await run(() => api.post<{ expiresOn: string | null }>(`/records/${r.id}/decide`, { approve, note: note || undefined, ...(fix ? { fix } : {}), ...(approve && r.office ? { office: officeData } : {}) }));
    if (ok) {
      setFlash(!approve ? `${r.item} sent back to ${sender} with your reason. They see it under Sent for approval.`
        : fix ? `${r.item} approved with the date corrected. New expiry ${fmt(ok.expiresOn)}. Filed in ${r.pilot}'s binder.`
        : `${r.item} approved and filed in ${r.pilot}'s binder.${r.office ? ' The office boxes are printed on the filed form.' : ''}`);
      setTyped({ id: null, note: '', fixDate: '' }); setOffice(null); setSelId(null); q.reload();
    }
  }
  async function batch() {
    const r = await run(() => api.post<{ approved: number; skipped: { id: number; why: string }[] }>('/records/approve-batch', { ids: ticked }));
    if (r) { setFlash(`${r.approved} approved.${r.skipped.length ? ` ${r.skipped.length} skipped (${r.skipped.map((s) => s.why).join(', ')}).` : ''}`); setChecked([]); q.reload(); }
  }
  async function decideProfile(c: ProfileChange, approve: boolean) {
    const why = decline?.id === c.id ? decline.note.trim() : '';
    if (!approve && !why) return setDecline({ id: c.id, note: '', err: decline?.id === c.id });
    const r = await run(() => api.post<{ recalculated: number }>(`/profile-changes/${c.id}/decide`, { approve, ...(approve ? {} : { note: why }) }));
    if (r) { setDecline(null); setFlash(approve ? `${label(c.field)} change approved for ${c.pilot}.${r.recalculated ? ` ${r.recalculated} medical date recalculated and waiting for approval.` : ''}` : `${label(c.field)} change declined. ${c.requested_by} sees your reason under Sent for approval.`); pc.reload(); q.reload(); }
  }

  return (
    <>
      <div><h1>Approval queue</h1><div className="muted small">{me.can.approveOwnEntries ? 'Records you entered yourself are marked. Approving one skips the second check, and the audit pack says so.' : "You can't approve a record you entered yourself."}</div></div>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {err && <div className="flash err">{err}</div>}
      {(pc.data?.length ?? 0) > 0 && (
        <section className="card">
          <h2>Personal details to approve</h2>
          <p className="small muted" style={{ marginTop: 4 }}>These change how medical expiry is worked out, so they need a second person.</p>
          <table className="list"><thead><tr><th>Pilot</th><th>Field</th><th>From</th><th>To</th><th /></tr></thead>
            <tbody>{pc.data!.map((c) => (
              <tr key={c.id}><td>{c.pilot}</td><td>{label(c.field)}</td><td>{show(c.from)}</td><td><b>{show(c.to)}</b></td>
                <td className="row" style={{ gap: 6 }}><button className="btn small primary" disabled={busy} onClick={() => decideProfile(c, true)}>Approve</button>{decline?.id !== c.id && <button className="btn small" disabled={busy} onClick={() => setDecline({ id: c.id, note: '' })}>Decline</button>}
                  {decline?.id === c.id && (
                    <div className="back-box" data-testid="decline-box" style={{ flex: '1 1 260px' }}>
                      <label className="field"><span>Why is it declined? <span className="hint">{c.requested_by} reads this under Sent for approval</span></span>
                        <textarea autoFocus className={decline.err ? 'bad' : ''} value={decline.note} maxLength={1000} onChange={(e) => setDecline({ id: c.id, note: e.target.value })} /></label>
                      {decline.err && !decline.note.trim() && <div className="field-err" role="alert">Write the reason first. A change is never declined without one.</div>}
                      <div className="row" style={{ gap: 8 }}><button className="btn small danger" disabled={busy} onClick={() => decideProfile(c, false)}>Decline with this reason</button><button className="btn link small" onClick={() => setDecline(null)}>Cancel</button></div>
                    </div>
                  )}</td></tr>
            ))}</tbody>
          </table>
        </section>
      )}
      {mine.length === 0 && <div className="card muted">Nothing waiting for you.</div>}
      {mine.length > 0 && (
        <div className="panes list-detail">
          <section className="card">
            <div className="row between"><h2>Waiting for you ({mine.length})</h2>{ticked.length > 0 && <button className="btn small primary" disabled={busy} onClick={batch}>Approve {ticked.length} selected</button>}</div>
            {mine.map((r) => (
              <div key={r.id} className={`queue-row${sel?.id === r.id ? ' on' : ''}`}>
                <input type="checkbox" aria-label={`Select ${r.item} for ${r.pilot}`} checked={checked.includes(r.id)} onChange={(e) => setChecked(e.target.checked ? [...checked, r.id] : checked.filter((x) => x !== r.id))} />
                <button onClick={() => pick(r.id)} aria-current={sel?.id === r.id ? 'true' : undefined}>
                  <b>{r.pilot}</b> · {r.item}<div className="tiny muted">{r.section}{r.completed_on ? ` · completed ${fmt(r.completed_on)}` : ''}{r.replaces_id ? ' · correction' : ''}</div>
                  <div className="tiny muted">{r.entered_by_id === me.id ? <b className="warn-text">Entered by you</b> : r.entered_by === r.pilot ? 'Sent by the pilot' : `Entered by ${r.entered_by}`} {fmtTime(r.created_at)}{r.source === 'paper' ? ' · from the paper binder' : r.source === 'aerostudies' ? ' · from AeroStudies' : ''}</div>
                </button>
              </div>
            ))}
          </section>
          {sel && (
            <section className="card col" style={{ flex: '2 1 420px', scrollMarginTop: 12 }} ref={detail} key={sel.id}>
              <h2>{sel.item}</h2>
              {sel.item_description && <div className="small muted" data-testid="item-description" style={{ whiteSpace: 'pre-line' }}>{sel.item_description}</div>}
              <div className="small">{sel.pilot} · {sel.section} · <button className="btn link small" onClick={() => navigate(`/pilots/${sel.pilot_id}?item=${sel.item_id}`)}>Open binder</button></div>
              {sel.canApprove && sel.pilot_id === me.pilotId ? <div className="flash warn" data-testid="about-self">This record is about you{sel.entered_by_id === me.id ? ' and you sent it in' : ''}. Approving it yourself skips the second check, and the audit log and audit pack will say it was approved by the pilot it is about.</div>
                : sel.canApprove && sel.entered_by_id === me.id && <div className="flash warn" data-testid="own-entry">You entered this record. Approving it yourself skips the second check, and the audit pack will say it was entered and approved by the same person.</div>}
              {sel.document_id && sel.text_state === 'no_text' && <div className="muted small">No text found in this document: check it by eye.</div>}
              {sel.office && sel.document_id && sel.office.onPage ? (
                // The form as it was sent, with its office boxes to fill in right on the page.
                <div className="col" data-testid="office-on-page" style={{ gap: 6 }}>
                  <div className="small"><b>Office use:</b> fill in the highlighted boxes on the form, then approve. {sel.office.fields.some((f) => sel.office!.prefill[f.key]) && 'The date and your initials are filled in for you; change them if they are wrong.'}</div>
                  <FormPage url={`/api/documents/${sel.document_id}`} fields={sel.office.fields} step={OFFICE_STEP} data={officeData} onPatch={patchOffice}
                    errors={new Map(office?.id === sel.id && office.tried ? officeProblems.map((p) => [p.key, p.message]) : [])} sigs={{}} onSigned={() => {}} grades={[]}
                    focus={office?.id === sel.id ? office.focus ?? null : null} locked={busy} names={{ examiner: me.name, candidate: sel.pilot }}
                    toolbar={<a className="btn link small" href={`/api/documents/${sel.document_id}`} target="_blank" rel="noopener">Open the PDF</a>} />
                </div>
              ) : sel.document_id ? (sel.document_mime?.startsWith('image/')
                // A photo in an iframe shows at full size (only its corner fits): fit it to the box as PDFs are.
                ? <DocLink className="doc-img" href={`/api/documents/${sel.document_id}`} title="Open the photo full size"><img src={`/api/documents/${sel.document_id}`} alt="The uploaded photo" /></DocLink>
                : <><iframe className="doc" src={`/api/documents/${sel.document_id}`} title="Document" /><div><DocLink className="btn small" href={`/api/documents/${sel.document_id}`}>Open full screen</DocLink></div></>) : (sel.canSeeDocument ? <div className="small warn-text">No document attached. Approving files this record with no proof in the binder.</div> : <div className="muted small">You cannot see this document.</div>)}
              <div className="split small">
                <div><b>Completed</b><div>{fmt(sel.completed_on)}</div><div className="tiny muted">{sel.entered_by === sel.pilot ? 'Sent by the pilot' : `Entered by ${sel.entered_by}`} {fmtTime(sel.created_at)}</div></div>
                <div><b>New expiry</b>
                  {sel.expires_now !== undefined
                    ? <div data-testid="expiry-changed"><b>{fmt(sel.expires_now)}</b>{sel.current_expires_on && <span className="muted"> (replaces {fmt(sel.current_expires_on)})</span>}
                        <div className="tiny warn-text">The rules changed after this was sent ({fmt(sel.expires_on)} then). Approving files it with {fmt(sel.expires_now)}.</div></div>
                    : <div>{fmt(sel.expires_on)}{sel.current_expires_on && <span className="muted"> (replaces {fmt(sel.current_expires_on)})</span>}</div>}
                </div>
              </div>
              {sel.read && (sel.read.item || sel.read.expiry || sel.read.issued) && (
                <div className="read-from" aria-label="Read from the document">
                  <div className="tiny muted">Read from the document. Suggestions only: check them against the page.</div>
                  {sel.read.item && (sel.read.item.matches
                    ? <div className="small">Looks like: {sel.read.item.name} <span className="ok-text">matches</span></div>
                    : <div className="small warn-text">Looks like {sel.read.item.name}, not {sel.item}.</div>)}
                  {sel.read.expiry && <DateLine label="Expiry printed" hit={sel.read.expiry} entered={sel.expires_on} busy={busy || !!sel.override_reason}
                    onAccept={() => decide(sel, true, { documentExpiry: sel.read!.expiry!.date })}
                    onUse={() => openBack(`The document shows an expiry of ${fmt(sel.read!.expiry!.date)}, but ${fmt(sel.expires_on)} was entered. Please check the date and send it again.`)} />}
                  {sel.read.issued && <DateLine label="Issued / completed" hit={sel.read.issued} entered={sel.completed_on} busy={busy || !!sel.override_reason}
                    onAccept={sel.rule === 'document' ? undefined : () => decide(sel, true, { completedOn: sel.read!.issued!.date })}
                    onUse={() => openBack(`The document shows ${fmt(sel.read!.issued!.date)} as the date it was issued or completed, but ${fmt(sel.completed_on)} was entered. Please check the date and send it again.`)} />}
                </div>
              )}
              {sel.office && (() => {
                // Office boxes the form has no place for (or a form made in the app): filled in here, as a list.
                const list = sel.office.onPage && sel.document_id ? sel.office.fields.filter((f) => !f.place) : sel.office.fields;
                const shown = office?.id === sel.id && office.tried ? officeProblems : [];
                return (
                  <div className="read-from" aria-label="Office use" data-testid="office-boxes">
                    {list.length > 0 && <>
                      <b className="small">Office use</b>
                      {list.map((f) => <FieldInput key={f.key} f={f} grades={[]} value={officeData[f.key]} onChange={(v) => patchOffice({ [f.key]: v })} />)}
                    </>}
                    {shown.length > 0 && <div className="field-err" role="alert">{shown.map((p) => p.message).join(' ')}</div>}
                    <div className="tiny muted">Printed on the filed form when you approve it, with your name and the time on its signing record. The copy that was sent is kept.</div>
                  </div>
                );
              })()}
              {sel.initialCourse && <div className="small warn-text" role="alert" data-testid="initial-course">The last one ran out 24 months or more before this. The manual (TPM 2.8.4) calls for the initial course, not the recurrent one: check this record is for the initial training before approving.</div>}
              <HowWorkedOut text={sel.explanation} />
              {sel.override_reason && <div className="small">Date set by hand: {sel.override_reason}</div>}
              {sel.note && <div className="small">Note: {sel.note}</div>}
              {!sel.override_reason && (
                <details className="small">
                  <summary>The date entered is wrong: approve with the date on the document</summary>
                  <div className="row" style={{ marginTop: 8, alignItems: 'end' }}>
                    <label className="field"><span>{sel.rule === 'document' ? 'Expiry printed on the document' : 'Date completed, as on the document'}</span>
                      <input type="date" value={fixDate} onChange={(e) => setFixDate(e.target.value)} data-testid="fix-date" /></label>
                    <button className="btn" disabled={busy || !fixDate} onClick={() => decide(sel, true, sel.rule === 'document' ? { documentExpiry: fixDate } : { completedOn: fixDate })}>Approve with this date</button>
                  </div>
                  <div className="tiny muted" style={{ marginTop: 4 }}>The expiry is worked out again from this date. The change and your name are kept with the record and in the audit log.</div>
                </details>
              )}
              {!back ? (
                <>
                  <label className="field"><span>Note with the approval <span className="hint">optional; {senderOf(sel)} sees it with the result</span></span><input value={note} onChange={(e) => setNote(e.target.value)} /></label>
                  <div className="row"><button className="btn primary" disabled={busy} onClick={() => decide(sel, true)}>{sel.office ? 'Fill in and approve' : 'Approve and file'}</button><button className="btn danger" disabled={busy} onClick={() => openBack('')}>Send back…</button></div>
                </>
              ) : (
                <div className="back-box" ref={backBox} data-testid="back-box">
                  <label className="field"><span>Why is it being sent back? <span className="hint">needed; {senderOf(sel)} reads this under Sent for approval</span></span>
                    <textarea autoFocus className={backErr ? 'bad' : ''} value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} aria-invalid={backErr} /></label>
                  <div className="chips" aria-label="Common reasons">
                    {QUICK.map(([short, text]) => <button key={short} type="button" className="chip" onClick={() => setNote(text)}>{short}</button>)}
                  </div>
                  {backErr && <div className="field-err" role="alert">Write the reason first. Nothing is sent back without one.</div>}
                  <div className="row"><button className="btn danger" disabled={busy} onClick={() => decide(sel, false)}>Send back with this reason</button><button className="btn link" onClick={() => setTyped({ id: sel.id, note: '', fixDate })}>Cancel</button></div>
                </div>
              )}
            </section>
          )}
        </div>
      )}
      {others.length > 0 && (
        <section className="card">
          <h2>Waiting for someone else ({others.length})</h2>
          <p className="small muted" style={{ marginTop: 4 }}>You entered these, or they're outside what you can approve.</p>
          <table className="list"><tbody>{others.map((r) => <tr key={r.id}><td>{r.pilot}</td><td>{r.item}</td><td className="small muted">from {r.entered_by}, {fmtTime(r.created_at)}</td></tr>)}</tbody></table>
        </section>
      )}
    </>
  );
}
/** Who reads the result: the pilot who sent it from their phone, or the person who entered it. */
const senderOf = (r: Pending) => (r.entered_by === r.pilot ? 'the pilot' : r.entered_by);
// Common reasons, one tap each: they fill the box and can be changed before sending.
const QUICK: [string, string][] = [
  ['Blurry or cut off', 'The scan is blurry or part of the page is cut off. Scan the whole page again and send it.'],
  ['Wrong document', 'This is not the right document for this item. Send the one this item asks for.'],
  ['Date does not match', 'The date entered does not match the date on the document. Check the date and send it again.'],
  ['Page or signature missing', 'A page or a signature is missing. Send the complete, signed document.'],
];
function DateLine({ label, hit, entered, onUse, onAccept, busy }: { label: string; hit: { date: string; line: string; differs: boolean }; entered: string | null; onUse: () => void; onAccept?: () => void; busy?: boolean }) {
  return (
    <div className="small">
      {label}: <b>{fmt(hit.date)}</b> <span className="muted tiny">from “{hit.line}”</span>
      {hit.differs && (
        <div className="warn-text">Entered as {fmt(entered)}.{' '}
          {onAccept && <><button className="btn link small" disabled={busy} onClick={onAccept}>Approve with {fmt(hit.date)}</button>{' or '}</>}
          <button className="btn link small" onClick={onUse}>write a send-back note</button>
        </div>
      )}
    </div>
  );
}
const LABELS: Record<string, string> = { dob: 'Date of birth', licenceType: 'Licence type', singlePilotPax: 'Single-pilot with passengers' };
const label = (f: string) => LABELS[f] ?? f;
const show = (v: unknown) => (v === true ? 'Yes' : v === false ? 'No' : v == null || v === '' ? '—' : typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? fmt(v) : String(v));
