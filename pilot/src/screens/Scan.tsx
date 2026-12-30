import { useEffect, useMemo, useRef, useState } from 'react';
import { api, goToSignIn, type BinderItem, type MyBinder, type Preview } from '../api';
import { navigate, toTop, useAskedAgain } from '../router';
import { Header, ItemChip, errText, fmt, itemLine, todayIso } from '../ui';
import { Chev, Icon, Tile } from '../icons';
import { Camera } from '../scan/Camera';
import { Crop } from '../scan/Crop';
import { pagesToPdf, photoFromFile, warmPdfMaker, type Page, type Photo } from '../scan/image';
import { clearDraft, loadDraft, saveDraft } from '../store';

const MAX_BYTES = 25 * 1024 * 1024;
type Step = 'pages' | 'camera' | 'crop' | 'send' | 'done';

/** What the date field means for each kind of item. */
const DATE_FIELD: Record<string, { field: 'completedOn' | 'documentExpiry'; label: string } | null> = {
  recurrent: { field: 'completedOn', label: 'Date completed' },
  medical: { field: 'completedOn', label: 'Medical exam date' },
  document: { field: 'documentExpiry', label: 'Expiry date printed on it' },
  initial: { field: 'completedOn', label: 'Date completed' },
  evidence: { field: 'completedOn', label: 'Date on the document (optional)' },
  confirm: { field: 'completedOn', label: 'Date completed' },
};

/** Items the pilot sends from the phone (licence, medical, passport, outside courses), not ones the office files. */
export const pilotSends = (i: BinderItem) => i.by !== 'office' && i.status !== 'na';

export function ScanScreen({ binder, userId, itemId: linkedItem, onSent }: { binder: MyBinder; userId: number; itemId: number | null; onSent: () => void }) {
  const [step, setStep] = useState<Step>('pages');
  const [pages, setPages] = useState<Page[]>([]);
  const [itemId, setItemId] = useState<number | null>(linkedItem);
  const [scannedFor, setScannedFor] = useState<number | null>(null); // the item an unsent scan was made for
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
  const first = useRef(true);
  useEffect(() => { if (first.current) first.current = false; else toTop(); }, [step]);
  // The Scan tab tapped again: after sending, or with nothing scanned yet, start afresh.
  useAskedAgain('/scan', () => {
    if (step !== 'done' && (step !== 'pages' || pages.length)) return;
    const item = Number(new URLSearchParams(location.search).get('item')) || null;
    setResult(null); setNotice(null); setItemId(item); setStep('pages');
  });
  // Free the page images when leaving the screen.
  const pagesRef = useRef(pages); pagesRef.current = pages;
  useEffect(() => () => pagesRef.current.forEach((p) => URL.revokeObjectURL(p.url)), []);

  // Pick up an unsent scan from before (app closed, no signal, signed out by the timer).
  useEffect(() => {
    loadDraft(userId).then((d) => {
      if (d) {
        setPages(d.pages.map((p) => ({ ...p, url: URL.createObjectURL(p.blob) })));
        if (!linkedItem && d.itemId) setItemId(d.itemId);
        setScannedFor(d.itemId);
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
        <div className="done">
          <div className="done-mark"><Icon i="check" w={2.4} /></div>
          <h1>Sent for approval</h1>
          <p><b>{result.item}</b></p>
          {result.expiresOn && <p className="muted">Valid to {fmt(result.expiresOn)} once approved</p>}
          <button className="btn primary block big" onClick={() => navigate('/')}>Done</button>
          {/* A new document starts with nothing chosen: keeping the last item would make it easy to send a WHMIS
              certificate as the CPR course just sent. */}
          <button className="btn block big" onClick={() => { setResult(null); setItemId(null); navigate('/scan', { replace: true }); setStep('pages'); }}>Scan another document</button>
        </div>
      </div>
    );
  }

  const openCamera = () => { setNotice(null); setStep('camera'); };
  // What the pilot is behind on, soonest first: one tap says what the scan is.
  const needed = binder.items.filter((i) => pilotSends(i) && !i.pending && ['expired', 'due30', 'missing'].includes(i.status))
    .sort((a, b) => (a.daysLeft ?? 999) - (b.daysLeft ?? 999)).slice(0, 6);
  const move = (i: number, d: number) => setPages((ps) => { const a = [...ps]; const [x] = a.splice(i, 1); a.splice(i + d, 0, x); return a; });
  const remove = (i: number) => setPages((ps) => { URL.revokeObjectURL(ps[i].url); return ps.filter((_, j) => j !== i); });

  const other = scannedFor != null && scannedFor !== itemId ? binder.items.find((i) => i.itemId === scannedFor) : undefined;
  const target = binder.items.find((i) => i.itemId === itemId && pilotSends(i));
  return (
    <div className="screen scan">
      <Header title={pages.length ? 'Pages' : 'Scan'} right={pages.length ? <span className="page-count">{pages.length} page{pages.length === 1 ? '' : 's'}</span> : undefined} />
      {notice && <div className="flash err" role="alert">{notice}</div>}
      {restored && pages.length > 0 && <div className="flash info" role="status">Not sent yet. Saved on this phone.{other && ` Scanned for ${other.name}.`}</div>}
      {target && (
        <div className="target" data-testid="scan-for">
          <span className="grow"><span className="row-sub">Sending</span><span className="row-title">{target.name}</span></span>
          <button className="icon-btn" aria-label="Choose something else" onClick={() => { setItemId(null); navigate('/scan', { replace: true }); }}><Icon i="close" /></button>
        </div>
      )}
      {!pages.length ? (
        <>
          <div className="sources">
            <button className="source main" onClick={openCamera}><span className="finder"><i /><i /><i /><i /><Icon i="camera" w={1.5} /></span><b>Open camera</b></button>
            <button className="source" onClick={() => pickPhotos.current?.click()}><Icon i="photos" /><b>Choose photos</b></button>
            <button className="source" onClick={() => pickPdf.current?.click()}><Icon i="file" /><b>Choose a PDF</b></button>
          </div>
          {!target && needed.length > 0 && (
            <section className="group" data-testid="scan-needed">
              <h2>Needed from you</h2>
              <ul className="list">
                {needed.map((i) => <li key={i.itemId}><button className="list-row" onClick={() => setItemId(i.itemId)}>
                  <Tile i="file" tone={i.status === 'due30' ? 'warn' : 'bad'} /><span className="grow"><span className="row-title">{i.name}</span><span className="row-sub">{i.status === 'missing' ? 'Not on file' : itemLine(i)}</span></span><ItemChip i={i} /><Chev />
                </button></li>)}
              </ul>
            </section>
          )}
        </>
      ) : (
        <>
          <ol className="thumbs" aria-label="Scanned pages">
            {pages.map((p, i) => (
              <li key={p.id}>
                <img src={p.url} alt={`Page ${i + 1}`} />
                <button className="thumb-x" onClick={() => remove(i)} aria-label={`Remove page ${i + 1}`}><Icon i="close" w={2.4} /></button>
                <div className="thumb-tools">
                  <button onClick={() => move(i, -1)} disabled={i === 0} aria-label={`Move page ${i + 1} earlier`}><Icon i="left" /></button>
                  <span>{i + 1}</span>
                  <button onClick={() => move(i, 1)} disabled={i === pages.length - 1} aria-label={`Move page ${i + 1} later`}><Icon i="right" /></button>
                </div>
              </li>
            ))}
            <li className="add"><button onClick={openCamera}><Icon i="plus" /><b>Add a page</b></button></li>
          </ol>
          <div className="actions two">
            <button className="btn big" onClick={() => pickPhotos.current?.click()}>Add photos</button>
            <button className="btn primary big" onClick={() => setStep('send')}>Next</button>
          </div>
        </>
      )}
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
  // The likely ones as buttons above the full list: what is expired, running out or missing.
  const likely = items.filter((i) => !i.pending && ['expired', 'due30', 'missing'].includes(i.status)).slice(0, 4);
  const choose = (v: number | '') => { setItemId(v); onItem(v || null); };
  return (
    <div className="screen send">
      <Header title="Details" back={sending ? undefined : onBack} />
      <div className="sheaf">
        {pdfFile ? <Tile i="file" /> : <span className="fan">{pages.slice(0, 3).map((p) => <img key={p.id} src={p.url} alt="" />)}</span>}
        <span className="grow"><span className="row-title">{pdfFile ? pdfFile.name : `${pages.length} page${pages.length === 1 ? '' : 's'}`}</span><span className="row-sub">{pdfFile ? `PDF, ${pdfFile.size < 1048576 ? `${Math.max(1, Math.round(pdfFile.size / 1024))} KB` : `${(pdfFile.size / 1048576).toFixed(1)} MB`}` : 'Sent as one PDF'}</span></span>
      </div>
      {!items.length ? <p className="none">There is nothing for you to send. The office files your items.</p> : (
        <div className="field">
          <span id="what">Document</span>
          {likely.length > 1 && (
            <div className="chips" role="group" aria-label="Needed from you">
              {likely.map((i) => <button key={i.itemId} type="button" className="chip" aria-pressed={itemId === i.itemId} disabled={sending} onClick={() => choose(i.itemId)}>{i.name}</button>)}
            </div>
          )}
          <select value={itemId} onChange={(e) => choose(e.target.value ? Number(e.target.value) : '')} disabled={sending} aria-labelledby="what" data-testid="item-select">
            <option value="">Choose…</option>
            {grouped.map(([sec, list]) => (
              <optgroup key={sec} label={sec}>
                {list.map((i) => <option key={i.itemId} value={i.itemId}>{i.name}</option>)}
              </optgroup>
            ))}
          </select>
        </div>
      )}
      {item && df && (
        <label className="field">
          <span>{df.label}</span>
          <input type="date" value={date} max={df.field === 'completedOn' ? todayIso() : undefined} onChange={(e) => setDate(e.target.value)} disabled={sending} data-testid="date" />
        </label>
      )}
      {item && (date || item.rule === 'evidence') && (
        <div className={`preview ${preview && !previewErr ? 'in' : ''}`} aria-live="polite">
          {previewErr ? <span className="err-text">{previewErr}</span>
            : !preview ? <span className="muted">Working out the new date…</span>
            : preview.expiresOn ? <><Icon i="calendar" /><span>Valid to <b data-testid="preview-date">{fmt(preview.expiresOn)}</b> once approved</span></>
            : <span className="muted">{preview.steps?.[0] ?? 'No expiry date'}</span>}
        </div>
      )}
      <label className="field">
        <span>Note (optional)</span>
        <textarea value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} disabled={sending} />
      </label>
      <div className="actions">
        {err && <div className="flash err" role="alert">{err}</div>}
        {sending ? (
          <div className="progress" role="progressbar" aria-label="Sending" aria-valuenow={Math.round(progress! * 100)} aria-valuemin={0} aria-valuemax={100}>
            <div style={{ width: `${Math.max(4, progress! * 100)}%` }} /><span>{progress! < 1 ? `Sending ${Math.round(progress! * 100)}%` : 'Saving…'}</span>
          </div>
        ) : (
          <button className="btn primary block big" onClick={send} disabled={!item}>Send for approval</button>
        )}
      </div>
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
    x.onerror = () => reject(new Error(navigator.onLine === false ? 'No signal. Saved on this phone.' : 'Could not reach the server. Your pages are saved on this phone: try again in a moment.'));
    x.send(form);
  });
}
