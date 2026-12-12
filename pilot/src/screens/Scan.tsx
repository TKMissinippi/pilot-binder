import { useEffect, useMemo, useRef, useState } from 'react';
import { api, goToSignIn, type BinderItem, type MyBinder, type Preview } from '../api';
import { navigate } from '../router';
import { Header, errText, fmt, todayIso } from '../ui';
import { Camera } from '../scan/Camera';
import { Crop } from '../scan/Crop';
import { pagesToPdf, photoFromFile, warmPdfMaker, type Page, type Photo } from '../scan/image';
import { clearDraft, loadDraft, saveDraft } from '../store';

const MAX_BYTES = 25 * 1024 * 1024;
type Step = 'pages' | 'camera' | 'crop' | 'send' | 'done';

/** What the date field means for each kind of item. */
const DATE_FIELD: Record<string, { field: 'completedOn' | 'documentExpiry'; label: string; hint: string } | null> = {
  recurrent: { field: 'completedOn', label: 'Date completed', hint: 'The day you did the training or check.' },
  medical: { field: 'completedOn', label: 'Medical exam date', hint: 'The date of the exam on your medical certificate.' },
  document: { field: 'documentExpiry', label: 'Expiry date printed on it', hint: 'For example the expiry on your passport.' },
  initial: { field: 'completedOn', label: 'Date completed', hint: '' },
  evidence: { field: 'completedOn', label: 'Date on the document (optional)', hint: '' },
  confirm: { field: 'completedOn', label: 'Date completed', hint: '' },
};

/** Items the pilot sends from the phone (licence, medical, passport, outside courses), not ones the office files. */
export const pilotSends = (i: BinderItem) => i.by !== 'office' && i.status !== 'na';

export function ScanScreen({ binder, userId, itemId: linkedItem, onSent }: { binder: MyBinder; userId: number; itemId: number | null; onSent: () => void }) {
  const [step, setStep] = useState<Step>('pages');
  const [pages, setPages] = useState<Page[]>([]);
  const [itemId, setItemId] = useState<number | null>(linkedItem);
  const [restored, setRestored] = useState<boolean | null>(null); // null until the saved draft has been checked
  const [pdfFile, setPdfFile] = useState<File | null>(null);
  const [photos, setPhotos] = useState<Photo[]>([]);   // queue waiting to be cropped
  const [fromCamera, setFromCamera] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [result, setResult] = useState<{ item: string; expiresOn: string | null } | null>(null);
  const pickPhotos = useRef<HTMLInputElement>(null);
  const takePhoto = useRef<HTMLInputElement>(null);
  const pickPdf = useRef<HTMLInputElement>(null);

  useEffect(warmPdfMaker, []);
  // Free the page images when leaving the screen.
  const pagesRef = useRef(pages); pagesRef.current = pages;
  useEffect(() => () => pagesRef.current.forEach((p) => URL.revokeObjectURL(p.url)), []);

  // Pick up an unsent scan from before (app closed, no signal, signed out by the timer).
  useEffect(() => {
    loadDraft(userId).then((d) => {
      if (d) {
        setPages(d.pages.map((p) => ({ ...p, url: URL.createObjectURL(p.blob) })));
        if (!linkedItem && d.itemId) setItemId(d.itemId);
      }
      setRestored(!!d);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Keep the pages on the phone until they are sent.
  useEffect(() => {
    if (restored === null) return;
    if (pages.length) void saveDraft({ userId, pages: pages.map(({ id, blob, w, h }) => ({ id, blob, w, h })), itemId, savedAt: new Date().toISOString() });
    else void clearDraft();
  }, [pages, itemId, restored, userId]);

  if (!binder.canUpload) return <div className="screen"><Header title="Scan" back={() => navigate('/')} /><div className="flash err">Sending documents from the app is turned off. Ask the office.</div></div>;

  async function addFiles(files: FileList | null) {
    if (!files?.length) return;
    setNotice(null);
    const out: Photo[] = [];
    for (const f of Array.from(files)) {
      if (f.type === 'application/pdf') { setPdfFile(f); setPages([]); setStep('send'); return; }
      try { out.push(await photoFromFile(f)); } catch (e) { setNotice(errText(e)); }
    }
    if (out.length) { setPhotos(out); setFromCamera(false); setStep('crop'); }
  }

  if (step === 'camera') {
    return <Camera count={pages.length}
      onShot={(p) => { setPhotos([p]); setFromCamera(true); setStep('crop'); }}
      onClose={() => setStep('pages')}
      onUnavailable={(why) => { setNotice(why); setStep('pages'); takePhoto.current?.click(); }} />;
  }
  if (step === 'crop' && photos[0]) {
    return <Crop key={photos.length + ':' + pages.length} photo={photos[0]}
      onCancel={() => { const rest = photos.slice(1); setPhotos(rest); setStep(fromCamera ? 'camera' : rest.length ? 'crop' : 'pages'); }}
      onDone={(pg) => {
        setPages((ps) => [...ps, pg]);
        const rest = photos.slice(1);
        setPhotos(rest);
        setStep(rest.length ? 'crop' : fromCamera ? 'camera' : 'pages');
      }} />;
  }
  if (step === 'send') {
    return <SendForm binder={binder} initialItem={itemId} onItem={setItemId} pages={pages} pdfFile={pdfFile}
      onBack={() => { if (pdfFile) { setPdfFile(null); } setStep('pages'); }}
      onSent={(r) => { setResult(r); setStep('done'); pages.forEach((p) => URL.revokeObjectURL(p.url)); setPages([]); setPdfFile(null); void clearDraft(); onSent(); }} />;
  }
  if (step === 'done' && result) {
    return (
      <div className="screen">
        <Header title="Sent" />
        <div className="done">
          <div className="done-mark" aria-hidden="true">✓</div>
          <h2>Sent for approval</h2>
          <p><b>{result.item}</b> is now in the approval queue at the office.</p>
          {result.expiresOn && <p>Once approved, it will be current until <b>{fmt(result.expiresOn)}</b>.</p>}
          <p className="muted small">You will see it marked "waiting for approval" on your status screen until then.</p>
          <button className="btn primary block big" onClick={() => navigate('/')}>Back to my status</button>
          {/* A new document starts with nothing chosen: keeping the last item would make it easy to send a WHMIS
              certificate as the CPR course just sent. */}
          <button className="btn block" onClick={() => { setResult(null); setItemId(null); navigate('/scan', { replace: true }); setStep('pages'); }}>Scan another document</button>
        </div>
      </div>
    );
  }

  const move = (i: number, d: number) => setPages((ps) => { const a = [...ps]; const [x] = a.splice(i, 1); a.splice(i + d, 0, x); return a; });
  const remove = (i: number) => setPages((ps) => { URL.revokeObjectURL(ps[i].url); return ps.filter((_, j) => j !== i); });

  return (
    <div className="screen">
      <Header title="Scan a document" back={() => navigate('/')} />
      {notice && <div className="flash err" role="alert">{notice}</div>}
      {restored && pages.length > 0 && <div className="flash info" role="status">These pages were saved on this phone and have not been sent yet.</div>}
      {!pages.length ? (
        <div className="scan-empty">
          <div className="scan-illus" aria-hidden="true">▭</div>
          <p>Take a photo of each page. The app finds the edges, straightens the page and puts all pages into one PDF.</p>
        </div>
      ) : (
        <>
          <h2 className="section-title">{pages.length} page{pages.length === 1 ? '' : 's'}</h2>
          <ol className="thumbs" aria-label="Scanned pages">
            {pages.map((p, i) => (
              <li key={p.id}>
                <img src={p.url} alt={`Page ${i + 1}`} />
                <span className="thumb-n">{i + 1}</span>
                <div className="thumb-tools">
                  <button onClick={() => move(i, -1)} disabled={i === 0} aria-label={`Move page ${i + 1} earlier`}>‹</button>
                  <button onClick={() => remove(i)} aria-label={`Remove page ${i + 1}`}>✕</button>
                  <button onClick={() => move(i, 1)} disabled={i === pages.length - 1} aria-label={`Move page ${i + 1} later`}>›</button>
                </div>
              </li>
            ))}
          </ol>
        </>
      )}
      <div className="col gap">
        <button className="btn primary block big" onClick={() => { setNotice(null); setStep('camera'); }}>{pages.length ? 'Add another page' : 'Open camera'}</button>
        <button className="btn block" onClick={() => pickPhotos.current?.click()}>Choose photos</button>
        {!pages.length && <button className="btn block" onClick={() => pickPdf.current?.click()}>Send a PDF file instead</button>}
        {pages.length > 0 && <button className="btn primary block big" onClick={() => setStep('send')}>Next: choose what this is</button>}
      </div>
      <input ref={pickPhotos} type="file" accept="image/*" multiple hidden onChange={(e) => { void addFiles(e.target.files); e.target.value = ''; }} data-testid="pick-photos" />
      <input ref={takePhoto} type="file" accept="image/*" capture="environment" hidden onChange={(e) => { void addFiles(e.target.files); e.target.value = ''; }} />
      <input ref={pickPdf} type="file" accept="application/pdf" hidden onChange={(e) => { void addFiles(e.target.files); e.target.value = ''; }} data-testid="pick-pdf" />
    </div>
  );
}

function SendForm({ binder, initialItem, onItem, pages, pdfFile, onBack, onSent }: {
  binder: MyBinder; initialItem: number | null; onItem: (id: number | null) => void; pages: Page[]; pdfFile: File | null;
  onBack: () => void; onSent: (r: { item: string; expiresOn: string | null }) => void;
}) {
  // Only what the pilot sends: checks, company courses and flight training are filed by the office or a training
  // captain, and a pilot could never open one of those again after sending it. Items marked not needed are left out.
  const items = useMemo(() => binder.items.filter(pilotSends)
    // In the binder's order, as the office laid it out (an older server sends no pos: by section, then name).
    .sort((a, b) => (a.pos != null && b.pos != null ? a.pos - b.pos : a.section.localeCompare(b.section) || a.name.localeCompare(b.name))), [binder]);
  const [itemId, setItemId] = useState<number | ''>(initialItem && items.some((i) => i.itemId === initialItem) ? initialItem : '');
  const item: BinderItem | undefined = items.find((i) => i.itemId === itemId);
  const df = item ? DATE_FIELD[item.rule] ?? DATE_FIELD.recurrent : null;
  // Blank, never today: a date nobody typed is too easy to send wrong (the office can still correct it).
  const [date, setDate] = useState('');
  const [note, setNote] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => { setDate(''); }, [item?.itemId]);
  // A message about a missing date or item goes away as soon as it is fixed.
  useEffect(() => { setErr(null); }, [itemId, date]);

  useEffect(() => {
    setPreview(null); setPreviewErr(null);
    if (!item || !df || (!date && item.rule !== 'evidence')) return;
    const t = setTimeout(() => {
      api.post<Preview>('/my/preview', { itemId: item.itemId, ...(date ? { [df.field]: date } : {}) })
        .then(setPreview, (e) => setPreviewErr(errText(e)));
    }, 250);
    return () => clearTimeout(t);
  }, [item, df, date]);

  const grouped = useMemo(() => {
    const m = new Map<string, BinderItem[]>();
    for (const i of items) m.set(i.section, [...(m.get(i.section) ?? []), i]);
    return [...m.entries()];
  }, [items]);

  async function send() {
    if (!item || !df) { setErr('Choose what this document is.'); return; }
    if (item.rule === 'document' && !date) { setErr('Enter the expiry date printed on the document.'); return; }
    if (!date && item.rule !== 'evidence') { setErr(`Enter the ${df.label.toLowerCase()} shown on the document.`); return; }
    if (date && date > todayIso() && df.field === 'completedOn') { setErr('The completed date cannot be in the future.'); return; }
    setErr(null); setProgress(0);
    try {
      const file = pdfFile ?? await pagesToPdf(pages);
      if (file.size > MAX_BYTES) throw new Error(`This document is ${(file.size / 1048576).toFixed(1)} MB. The limit is 25 MB: send fewer pages at a time.`);
      const form = new FormData();
      form.append('itemId', String(item.itemId));
      if (date) form.append(df.field, date);
      if (note.trim()) form.append('note', note.trim());
      const safe = item.name.replace(/[^\w\- ]+/g, '').trim().slice(0, 60) || 'Document';
      form.append('file', file, pdfFile?.name ?? `${safe} ${todayIso()}.pdf`);
      const r = await uploadWithProgress('/api/my/submit', form, setProgress);
      onSent({ item: item.name, expiresOn: r.expiresOn ?? null });
    } catch (e) {
      setErr(errText(e)); setProgress(null);
    }
  }

  const sending = progress != null;
  return (
    <div className="screen">
      <Header title="Send for approval" back={sending ? undefined : onBack} />
      <p className="muted small">{pdfFile ? `PDF file: ${pdfFile.name}` : `${pages.length} page${pages.length === 1 ? '' : 's'} will be sent as one PDF.`}</p>
      <label className="field">
        <span>What is this document?</span>
        <select value={itemId} onChange={(e) => { const v = e.target.value ? Number(e.target.value) : ''; setItemId(v); onItem(v || null); }} disabled={sending} data-testid="item-select">
          <option value="">Choose…</option>
          {grouped.map(([sec, list]) => (
            <optgroup key={sec} label={sec}>
              {list.map((i) => <option key={i.itemId} value={i.itemId}>{i.name}</option>)}
            </optgroup>
          ))}
        </select>
        <span className="hint">{items.length ? 'Only things you send are listed. The office files your checks and company training.' : 'Nothing in your binder is sent from the phone. Ask the office.'}</span>
      </label>
      {item && df && (
        <label className="field">
          <span>{df.label}</span>
          <input type="date" value={date} max={df.field === 'completedOn' ? todayIso() : undefined} onChange={(e) => setDate(e.target.value)} disabled={sending} data-testid="date" />
          {df.hint && <span className="hint">{df.hint}</span>}
        </label>
      )}
      {item && (
        <div className="preview" aria-live="polite">
          {!date && item.rule !== 'evidence' ? <span className="muted">Enter the date from the document to see the new expiry.</span>
            : previewErr ? <span className="err-text">{previewErr}</span>
            : !preview ? <span className="muted">Working out the new date…</span>
            : preview.expiresOn ? <>Once approved, current until <b data-testid="preview-date">{fmt(preview.expiresOn)}</b></>
            : <span className="muted">{preview.steps?.[0] ?? 'No expiry date for this item.'}</span>}
        </div>
      )}
      <label className="field">
        <span>Note for the office (optional)</span>
        <textarea value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} disabled={sending} placeholder="Anything they should know" />
      </label>
      {err && <div className="flash err" role="alert">{err}</div>}
      {sending ? (
        <div className="progress" role="progressbar" aria-valuenow={Math.round(progress! * 100)} aria-valuemin={0} aria-valuemax={100}>
          <div style={{ width: `${Math.max(4, progress! * 100)}%` }} /><span>{progress! < 1 ? `Sending… ${Math.round(progress! * 100)}%` : 'Saving at the office…'}</span>
        </div>
      ) : (
        <button className="btn primary block big" onClick={send} disabled={!item}>Send for approval</button>
      )}
    </div>
  );
}

/** fetch() cannot report upload progress, so this uses XMLHttpRequest (same headers and cookie as api.ts). */
function uploadWithProgress(url: string, form: FormData, onProgress: (f: number) => void): Promise<{ expiresOn: string | null; recordId: number }> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', url);
    x.withCredentials = true;
    x.setRequestHeader('x-pb-request', '1');
    x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    x.onload = () => {
      let data: any = null;
      try { data = JSON.parse(x.responseText); } catch { /* not JSON */ }
      if (x.status === 401) { goToSignIn(); reject(new Error('Your session ended. Sign in and send it again.')); return; }
      if (x.status >= 200 && x.status < 300) resolve(data);
      else reject(new Error(data?.error ?? `Sending failed (${x.status}).`));
    };
    x.onerror = () => reject(new Error(navigator.onLine === false ? 'No signal. Your pages are saved on this phone: send again when you have signal.' : 'Could not reach the server. Your pages are saved on this phone: try again in a moment.'));
    x.send(form);
  });
}
