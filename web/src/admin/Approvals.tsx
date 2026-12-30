import { useEffect, useRef, useState } from 'react';
import { api, type Me } from '../api';
import { navigate } from '../router';
import { fmt, fmtShort, fmtTime, HowWorkedOut, Loading, useAction, useLoad } from '../ui';
import type { FormField } from '../types';
import { OFFICE_STEP, checkAnswers } from '../../../server/src/lib/formRules';
import { FormPage } from './FormPage';
import { FieldInput } from './CheckForm';
import { DocPane, initials, Step, Toast } from './reviewParts';

interface Pending {
  id: number; pilot_id: number; pilot: string; item_id: number; item: string; item_description?: string | null; section: string; rule: string; completed_on: string | null; expires_on: string | null; explanation: string | null; initialCourse?: boolean;
  version: number; replaces_id: number | null; document_id: number | null; note: string | null; override_reason: string | null; created_at: string; entered_by: string; entered_by_id: number;
  form_submission_id: number | null; source: string | null; current_expires_on: string | null; expires_now?: string | null; canApprove: boolean; canSeeDocument: boolean; text_state: 'pending' | 'done' | 'no_text' | 'failed' | null; document_mime?: string | null;
  read: { item: { name: string; matches: boolean } | null; expiry: { date: string; line: string; differs: boolean } | null; issued: { date: string; line: string; differs: boolean } | null } | null;
  /** A form with office boxes: filled in here before it is approved (the date and the approver's initials already). */
  office?: { fields: FormField[]; prefill: Record<string, string>; onPage: boolean } | null;
}
interface ProfileChange { id: number; pilot_id: number; pilot: string; field: string; from: unknown; to: unknown; requested_at: string; requested_by: string }

/** The approval queue; with pilotId, only that pilot's (the To approve tab on their binder page). */
export function Approvals({ me, pilotId, onChanged }: { me: Me; pilotId?: number; onChanged?: () => void }) {
  const q = useLoad(() => api.get<Pending[]>('/approvals'));
  const pc = useLoad(() => (me.can.approveProfile ? api.get<ProfileChange[]>('/profile-changes') : Promise.resolve([])));
  const [selId, setSelId] = useState<number | null>(null);
  // On a phone the list and the record take turns on the screen: this says the record is showing.
  const [open, setOpen] = useState(false);
  const [find, setFind] = useState('');
  // What is typed belongs to the record it was typed for: it never carries over to another record, whether
  // another row is picked or the queue changes underneath (someone else decided the record shown).
  const [typed, setTyped] = useState<{ id: number | null; note: string; fixDate: string; back?: boolean; backErr?: boolean }>({ id: null, note: '', fixDate: '' });
  // Declining a personal-details change: which one, and the reason being typed for it.
  const [decline, setDecline] = useState<{ id: number; note: string; err?: boolean } | null>(null);
  const [checked, setChecked] = useState<number[]>([]);
  // The office boxes typed in, for the record they were typed for (like the note).
  const [office, setOffice] = useState<{ id: number; data: Record<string, unknown>; tried?: boolean; focus?: { key: string; n: number } } | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const { busy, err, setErr, run } = useAction();
  const detail = useRef<HTMLElement>(null);
  const backBox = useRef<HTMLDivElement>(null);
  // On a binder page: something was decided, so the page around the queue reads the binder again.
  const read = useRef(q.data);
  useEffect(() => { if (read.current && q.data !== read.current) onChanged?.(); read.current = q.data; }, [q.data]);
  // Where the list was scrolled to when a record was opened on a phone: closing the record goes back there.
  const listAt = useRef(0);
  // The phone's own back button closes the record first, instead of leaving the page.
  useEffect(() => {
    if (history.state?.apRecord) history.replaceState(null, '');
    const back = () => { const on = !!history.state?.apRecord; setOpen(on); if (!on) requestAnimationFrame(() => window.scrollTo(0, listAt.current)); };
    window.addEventListener('popstate', back);
    return () => window.removeEventListener('popstate', back);
  }, []);
  if (!q.data) return <Loading error={q.error} />;
  const queue = pilotId ? q.data.filter((r) => r.pilot_id === pilotId) : q.data;
  const profile = pilotId ? (pc.data ?? []).filter((c) => c.pilot_id === pilotId) : (pc.data ?? []);
  // One person's records together, whoever has waited longest first.
  const people = [...new Set(queue.filter((r) => r.canApprove).map((r) => r.pilot_id))];
  const mine = people.flatMap((id) => queue.filter((r) => r.canApprove && r.pilot_id === id));
  // Ticked rows that have since been approved or sent back no longer count.
  const ticked = checked.filter((id) => mine.some((r) => r.id === id));
  const others = queue.filter((r) => !r.canApprove);
  const sel = queue.find((r) => r.id === selId) ?? mine[0] ?? null;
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

  const words = find.trim().toLowerCase();
  const listed = words ? mine.filter((r) => `${r.pilot} ${r.item} ${r.section}`.toLowerCase().includes(words)) : mine;
  // Previous, next and "3 of 11" follow the list as it is shown, unless the record is not in what was searched for.
  const inOrder = sel && listed.some((r) => r.id === sel.id) ? listed : mine;
  const at = sel ? inOrder.findIndex((r) => r.id === sel.id) : -1;

  // The record starts above the screen when the page was scrolled down: bring its top back into view.
  const showTop = () => requestAnimationFrame(() => { const el = detail.current; if (el && el.getBoundingClientRect().top < 0) el.scrollIntoView({ block: 'start' }); });
  function pick(id: number) {
    if (!open && matchMedia('(max-width: 700px)').matches) { listAt.current = window.scrollY; history.pushState({ apRecord: true }, ''); }
    setSelId(id); setOpen(true); showTop();
  }
  // The queue again, and the menu's own count of it (Shell listens for this).
  const refresh = () => { q.reload(); window.dispatchEvent(new Event('pb:counts')); };
  const toList = () => { if (history.state?.apRecord) history.back(); else setOpen(false); };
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
    const next = inOrder[at + 1] ?? inOrder[at - 1] ?? null;
    const ok = await run(() => api.post<{ expiresOn: string | null }>(`/records/${r.id}/decide`, { approve, note: note || undefined, ...(fix ? { fix } : {}), ...(approve && r.office ? { office: officeData } : {}) }));
    if (ok) {
      setFlash(!approve ? `${r.item} sent back to ${sender} with your reason. They see it under Sent for approval.`
        : fix ? `${r.item} approved with the date corrected. New expiry ${fmt(ok.expiresOn)}. Filed in ${r.pilot}'s binder.`
        : `${r.item} approved and filed in ${r.pilot}'s binder.${r.office ? ' The office boxes are printed on the filed form.' : ''}`);
      setTyped({ id: null, note: '', fixDate: '' }); setOffice(null); setSelId(next?.id ?? null); refresh();
      if (next) showTop(); else { setFind(''); if (open) toList(); }
    } else refresh(); // someone else may have decided it: the list says what is still waiting
  }
  async function batch() {
    const r = await run(() => api.post<{ approved: number; skipped: { id: number; why: string }[] }>('/records/approve-batch', { ids: ticked }));
    if (r) { setFlash(`${r.approved} approved.${r.skipped.length ? ` ${r.skipped.length} skipped (${r.skipped.map((s) => s.why).join(', ')}).` : ''}`); setChecked([]); refresh(); }
  }
  async function decideProfile(c: ProfileChange, approve: boolean) {
    const why = decline?.id === c.id ? decline.note.trim() : '';
    if (!approve && !why) return setDecline({ id: c.id, note: '', err: decline?.id === c.id });
    const r = await run(() => api.post<{ recalculated: number }>(`/profile-changes/${c.id}/decide`, { approve, ...(approve ? {} : { note: why }) }));
    if (r) { setDecline(null); setFlash(approve ? `${label(c.field)} change approved for ${c.pilot}.${r.recalculated ? ` ${r.recalculated} medical date recalculated and waiting for approval.` : ''}` : `${label(c.field)} change declined. ${c.requested_by} sees your reason under Sent for approval.`); pc.reload(); refresh(); }
  }


  return (
    <div className="ap" data-open={open && sel?.id === selId}>
      {!pilotId && <h1>Approvals</h1>}
      <Toast msg={flash} onClose={() => setFlash(null)} err={err} onErrClose={() => setErr(null)} />
      {profile.length > 0 && (
        <section className="card ap-changes" aria-label="Changes to personal details">
          <h2>Personal details</h2>
          <ul>{profile.map((c) => (
            <li key={c.id}>
              <div className="ap-change-what"><b>{c.pilot}</b><span className="muted">{label(c.field)}</span></div>
              <div className="ap-change-val"><s>{show(c.from)}</s><Arrow /><b>{show(c.to)}</b></div>
              {decline?.id !== c.id && (
                <div className="ap-change-do">
                  <button className="btn small" disabled={busy} onClick={() => setDecline({ id: c.id, note: '' })}>Decline</button>
                  <button className="btn small primary" disabled={busy} aria-label={`Approve ${label(c.field).toLowerCase()} change for ${c.pilot}`} onClick={() => decideProfile(c, true)}>Approve</button>
                </div>
              )}
              {decline?.id === c.id && (
                <div className="ap-why" data-testid="decline-box">
                  <label className="field"><span>Reason for declining</span>
                    <textarea autoFocus className={decline.err ? 'bad' : ''} value={decline.note} maxLength={1000} onChange={(e) => setDecline({ id: c.id, note: e.target.value })} /></label>
                  {decline.err && !decline.note.trim() && <div className="field-err" role="alert">A reason is needed.</div>}
                  <div className="row ap-end"><button className="btn small" onClick={() => setDecline(null)}>Cancel</button><button className="btn small ap-red" disabled={busy} onClick={() => decideProfile(c, false)}>Decline change</button></div>
                </div>
              )}
            </li>
          ))}</ul>
        </section>
      )}
      {mine.length === 0 && profile.length === 0 && (pc.data || pc.error) && <div className="card ap-none"><Tick />Nothing to approve</div>}
      {mine.length > 0 && (
        <div className="ap-desk">
          <section className="card ap-list" aria-label="To approve">
            <div className="ap-list-head">
              {ticked.length > 0
                ? <><b>{ticked.length} selected</b><button className="btn small" onClick={() => setChecked([])}>Clear</button><button className="btn small primary" disabled={busy} onClick={batch}>Approve {ticked.length}</button></>
                : mine.length > 6 || find ? <input type="search" aria-label="Find in this list" placeholder="Find a person or item" value={find} onChange={(e) => setFind(e.target.value)} />
                : <h2>To approve ({mine.length})</h2>}
            </div>
            <div className="ap-rows">
              {listed.length === 0 && <p className="muted small ap-nohit">No match</p>}
              {people.map((pid) => {
                const rows = listed.filter((r) => r.pilot_id === pid);
                if (!rows.length) return null;
                return (
                  <div key={pid} className="ap-person" role="group" aria-label={rows[0].pilot}>
                    {!pilotId && <div className="ap-person-name"><span className="avatar" aria-hidden="true">{initials(rows[0].pilot)}</span><b>{rows[0].pilot}</b>{rows.length > 1 && <span className="muted">{rows.length}</span>}</div>}
                    {rows.map((r) => (
                      <div key={r.id} className={`ap-row${sel?.id === r.id ? ' on' : ''}`}>
                        <label className="ap-tick"><input type="checkbox" aria-label={`Select ${r.item} for ${r.pilot}`} checked={checked.includes(r.id)} onChange={(e) => setChecked(e.target.checked ? [...checked, r.id] : checked.filter((x) => x !== r.id))} /></label>
                        <button onClick={() => pick(r.id)} aria-current={sel?.id === r.id ? 'true' : undefined}>
                          <span className="ap-row-item"><span className="sr">{r.pilot} · </span>{r.item}</span>
                          <span className="ap-row-sub">{r.completed_on && fmtShort(r.completed_on)}{from(r, me) && <>{r.completed_on ? ' · ' : ''}{from(r, me)}</>}</span>
                          {(differs(r) || (!r.document_id && r.canSeeDocument) || r.replaces_id) && (
                            <span className="ap-flags">
                              {differs(r) && <i className="warn">Date differs</i>}
                              {!r.document_id && r.canSeeDocument && <i>No document</i>}
                              {!!r.replaces_id && <i>Correction</i>}
                            </span>
                          )}
                        </button>
                      </div>
                    ))}
                  </div>
                );
              })}
            </div>
          </section>
          {sel && (
            <section className="card ap-review" ref={detail} key={sel.id} aria-label={`${sel.item}, ${sel.pilot}`}>
              <header className="ap-head">
                <button className="ap-backto" onClick={toList}>‹ All {mine.length}</button>
                <div className="ap-title">
                  <h2>{sel.item}</h2>
                  <div className="small muted"><button className="btn link small" title="Open the binder" onClick={() => navigate(`/pilots/${sel.pilot_id}?item=${sel.item_id}`)}>{sel.pilot}</button> · {sel.section}</div>
                </div>
                <div className="ap-pager">
                  <span className="small muted">{at + 1} of {inOrder.length}</span>
                  <Step dir="prev" disabled={at <= 0} onClick={() => pick(inOrder[at - 1].id)} />
                  <Step dir="next" disabled={at >= inOrder.length - 1} onClick={() => pick(inOrder[at + 1].id)} />
                </div>
              </header>
              {sel.pilot_id === me.pilotId ? <div className="flash warn" data-testid="about-self">This is about you. Approving skips the second check.</div>
                : sel.entered_by_id === me.id && <div className="flash warn" data-testid="own-entry">You entered this. Approving skips the second check.</div>}
              <div className={`ap-body${sel.document_id ? '' : ' nodoc'}`}>
                <div className="ap-doc">
                  {sel.office && sel.document_id && sel.office.onPage ? (
                    // The form as it was sent, with its office boxes to fill in right on the page.
                    <div className="col" data-testid="office-on-page" style={{ gap: 6 }}>
                      <div className="small"><b>Office use:</b> fill in the highlighted boxes.</div>
                      <FormPage url={`/api/documents/${sel.document_id}`} fields={sel.office.fields} step={OFFICE_STEP} data={officeData} onPatch={patchOffice}
                        errors={new Map(office?.id === sel.id && office.tried ? officeProblems.map((p) => [p.key, p.message]) : [])} sigs={{}} onSigned={() => {}} grades={[]}
                        focus={office?.id === sel.id ? office.focus ?? null : null} locked={busy} names={{ examiner: me.name, candidate: sel.pilot }}
                        toolbar={<a className="btn link small" href={`/api/documents/${sel.document_id}`} target="_blank" rel="noopener">Open the PDF</a>} />
                    </div>
                  ) : sel.document_id ? <DocPane url={`/api/documents/${sel.document_id}`} image={!!sel.document_mime?.startsWith('image/')} name={sel.item} />
                    : <div className="ap-nodoc">{sel.canSeeDocument ? 'No document attached' : 'You cannot see this document'}</div>}
                </div>
                <div className="ap-facts">
                  {sel.read?.item && !sel.read.item.matches && <div className="flash warn">The document looks like {sel.read.item.name}, not {sel.item}.</div>}
                  <dl aria-label="Dates">
                    <div><dt>Completed</dt><dd>{fmt(sel.completed_on)}</dd>
                      {sel.read?.issued && <Reads hit={sel.read.issued} entered={sel.completed_on} busy={busy || !!sel.override_reason}
                        onAccept={sel.rule === 'document' ? undefined : () => decide(sel, true, { completedOn: sel.read!.issued!.date })}
                        onBack={() => openBack(`The document shows ${fmt(sel.read!.issued!.date)} as the date it was issued or completed, but ${fmt(sel.completed_on)} was entered. Please check the date and send it again.`)} />}
                    </div>
                    {sel.expires_now !== undefined
                      ? <div data-testid="expiry-changed"><dt>New expiry</dt><dd>{fmt(sel.expires_now)}</dd>
                          <p className="warn-text">The rules changed after this was sent. It was {fmt(sel.expires_on)} then.</p><div className="ap-how"><HowWorkedOut text={sel.explanation} /></div></div>
                      : <div><dt>New expiry</dt><dd>{sel.expires_on ? fmt(sel.expires_on) : 'None'}</dd>
                          {sel.read?.expiry && <Reads hit={sel.read.expiry} entered={sel.expires_on} busy={busy || !!sel.override_reason}
                            onAccept={() => decide(sel, true, { documentExpiry: sel.read!.expiry!.date })}
                            onBack={() => openBack(`The document shows an expiry of ${fmt(sel.read!.expiry!.date)}, but ${fmt(sel.expires_on)} was entered. Please check the date and send it again.`)} />}
                          <div className="ap-how"><HowWorkedOut text={sel.explanation} /></div>
                        </div>}
                    {sel.current_expires_on && <div><dt>Expiry on file</dt><dd className="plain">{fmt(sel.current_expires_on)}</dd></div>}
                    <div><dt>{sel.entered_by === sel.pilot ? 'Sent' : 'Entered'}</dt><dd className="plain">{fmtTime(sel.created_at)}{sel.entered_by !== sel.pilot && <span className="muted">by {sel.entered_by}</span>}</dd></div>
                    {sel.note && <div className="wide"><dt>Note</dt><dd className="plain">{sel.note}</dd></div>}
                    {sel.override_reason && <div className="wide"><dt>Date set by hand</dt><dd className="plain">{sel.override_reason}</dd></div>}
                  </dl>
                  {sel.document_id && sel.text_state === 'no_text' && <div className="small muted">The document could not be read. Check the dates by eye.</div>}
                  {sel.initialCourse && <div className="flash warn" role="alert" data-testid="initial-course">Lapsed over 24 months: initial course needed (TPM 2.8.4)</div>}
                  {sel.office && (() => {
                    // Office boxes the form has no place for (or a form made in the app): filled in here, as a list.
                    const list = sel.office.onPage && sel.document_id ? sel.office.fields.filter((f) => !f.place) : sel.office.fields;
                    const shown = office?.id === sel.id && office.tried ? officeProblems : [];
                    if (!list.length && !shown.length) return null;
                    return (
                      <div className="ap-office" aria-label="Office use" data-testid="office-boxes">
                        {list.length > 0 && <>
                          <b className="small">Office use</b>
                          {list.map((f) => <FieldInput key={f.key} f={f} grades={[]} value={officeData[f.key]} onChange={(v) => patchOffice({ [f.key]: v })} />)}
                        </>}
                        {shown.length > 0 && <div className="field-err" role="alert">{shown.map((p) => p.message).join(' ')}</div>}
                      </div>
                    );
                  })()}
                  {sel.item_description && <div className="small muted" data-testid="item-description" style={{ whiteSpace: 'pre-line' }}>{sel.item_description}</div>}
                  <div className="ap-more">
                    {!sel.override_reason && (
                      <details className="how">
                        <summary>Wrong date?</summary>
                        <div className="ap-fix">
                          <label className="field"><span>{sel.rule === 'document' ? 'Expiry on the document' : 'Completed, as on the document'}</span>
                            <input type="date" value={fixDate} onChange={(e) => setFixDate(e.target.value)} data-testid="fix-date" /></label>
                          <button className="btn small" disabled={busy || !fixDate} onClick={() => decide(sel, true, sel.rule === 'document' ? { documentExpiry: fixDate } : { completedOn: fixDate })}>Approve with this date</button>
                        </div>
                      </details>
                    )}
                  </div>
                </div>
              </div>
              <footer className="ap-bar">
                {!back ? (
                  <>
                    <input className="ap-note" aria-label={`Note to ${senderOf(sel)}`} placeholder="Note (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
                    <button className="btn danger" disabled={busy} onClick={() => openBack('')}>Send back</button>
                    <button className="btn primary ap-yes" disabled={busy} onClick={() => decide(sel, true)}>{sel.office ? 'Fill in and approve' : 'Approve'}</button>
                  </>
                ) : (
                  <div className="ap-why" ref={backBox} data-testid="back-box">
                    <label className="field"><span>Reason for sending it back</span>
                      <textarea autoFocus className={backErr ? 'bad' : ''} value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} aria-invalid={backErr} /></label>
                    {backErr && <div className="field-err" role="alert">A reason is needed.</div>}
                    <div className="ap-why-do">
                      <div className="chips" aria-label="Common reasons">
                        {QUICK.map(([short, text]) => <button key={short} type="button" className="chip" onClick={() => setNote(text)}>{short}</button>)}
                      </div>
                      <div className="row ap-end"><button className="btn" onClick={() => setTyped({ id: sel.id, note: '', fixDate })}>Cancel</button><button className="btn ap-red" disabled={busy} onClick={() => decide(sel, false)}>Send back to {senderOf(sel)}</button></div>
                    </div>
                  </div>
                )}
              </footer>
            </section>
          )}
        </div>
      )}
      {others.length > 0 && (
        <section className="card ap-others">
          <h2>Waiting for someone else ({others.length})</h2>
          <ul>{others.map((r) => <li key={r.id}><b>{r.pilot}</b><span>{r.item}</span><span className="small muted">{r.entered_by === r.pilot ? 'Sent' : `Entered by ${r.entered_by}`} {fmtShort(r.created_at)}</span></li>)}</ul>
        </section>
      )}
    </div>
  );
}
/** Where a record came from, when it was not simply sent by the pilot. */
function from(r: Pending, me: Me) {
  const via = r.source === 'paper' ? 'paper binder' : r.source === 'aerostudies' ? 'AeroStudies' : '';
  const who = r.entered_by_id === me.id ? 'Entered by you' : r.entered_by !== r.pilot && !via ? `Entered by ${r.entered_by}` : '';
  return [who, via].filter(Boolean).join(' · ');
}
const differs = (r: Pending) => !!(r.read?.issued?.differs || r.read?.expiry?.differs);
/** Who reads the result: the pilot who sent it from their phone, or the person who entered it. */
const senderOf = (r: Pending) => r.entered_by;
// Common reasons, one tap each: they fill the box and can be changed before sending.
const QUICK: [string, string][] = [
  ['Blurry or cut off', 'The scan is blurry or part of the page is cut off. Scan the whole page again and send it.'],
  ['Wrong document', 'This is not the right document for this item. Send the one this item asks for.'],
  ['Date does not match', 'The date entered does not match the date on the document. Check the date and send it again.'],
  ['Page or signature missing', 'A page or a signature is missing. Send the complete, signed document.'],
];
/** What the document itself says, under the date that was entered. */
function Reads({ hit, entered, onBack, onAccept, busy }: { hit: { date: string; line: string; differs: boolean }; entered: string | null; onBack: () => void; onAccept?: () => void; busy?: boolean }) {
  if (hit.date !== entered && !hit.differs) return <p className="muted ap-same" title={`from “${hit.line}”`}>Document says {fmt(hit.date)}</p>;
  if (!hit.differs) return <p className="ok-text ap-same" title={`from “${hit.line}”`}><Tick />Same on the document</p>;
  return (
    <div className="ap-differs">
      <span title={`from “${hit.line}”`}>Document says <b>{fmt(hit.date)}</b></span>
      <div className="row" style={{ gap: 6 }}>
        {onAccept && <button className="btn small" disabled={busy} onClick={onAccept}>Approve with {fmt(hit.date)}</button>}
        <button className="btn small" onClick={onBack}>Ask to fix</button>
      </div>
    </div>
  );
}
const Tick = () => <svg className="ap-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>;
const Arrow = () => <svg className="ap-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" role="img" aria-label="to"><path d="M5 12h14M13 6l6 6-6 6" /></svg>;
const LABELS: Record<string, string> = { dob: 'Date of birth', licenceType: 'Licence type', singlePilotPax: 'Single-pilot with passengers' };
const label = (f: string) => LABELS[f] ?? f;
const show = (v: unknown) => (v === true ? 'Yes' : v === false ? 'No' : v == null || v === '' ? '—' : typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? fmt(v) : String(v));
