// Pieces shared by the approvals and back-scan screens: the message that slides in, the "are you sure" window, and
// a document shown page by page inside the screen.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { DocLink, PdfPages } from '../DocViewer';
import { openPdf } from '../pdf';
import { Flash, Modal } from '../ui';
import './approvals.css';

export const initials = (name: string) => name.split(/\s+/).filter(Boolean).map((w) => w[0]).filter((_, i, a) => i === 0 || i === a.length - 1).join('').toUpperCase();

/** What just happened, at the foot of the screen, so it is seen wherever the page is scrolled to. What went wrong
 *  (`err`) shows in the same place, and stays until it is dismissed or the next thing is tried. */
export function Toast({ msg, onClose, err, onErrClose }: { msg: string | null; onClose: () => void; err?: string | null; onErrClose?: () => void }) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => { if (!msg) return; const t = setTimeout(() => close.current(), 9000); return () => clearTimeout(t); }, [msg]);
  if (err) return <div className="ap-toast"><div className="flash err" role="alert"><span>{err}</span>{onErrClose && <button className="btn link" onClick={onErrClose}>Dismiss</button>}</div></div>;
  return msg ? <div className="ap-toast"><Flash msg={msg} onClose={onClose} /></div> : null;
}

interface Question { title: string; text?: string; action: string }
/** Asks before something that can't simply be undone. `ask` answers true when the action was chosen. */
export function useAsk(): [ReactNode, (q: Question) => Promise<boolean>] {
  const [q, setQ] = useState<(Question & { done: (yes: boolean) => void }) | null>(null);
  const answer = (yes: boolean) => { q?.done(yes); setQ(null); };
  const node = q && (
    <Modal title={q.title} onClose={() => answer(false)}>
      {q.text && <p style={{ margin: 0 }}>{q.text}</p>}
      <div className="ap"><div className="row ap-end"><button className="btn" onClick={() => answer(false)}>Cancel</button><button className="btn ap-red" autoFocus onClick={() => answer(true)}>{q.action}</button></div></div>
    </Modal>
  );
  return [node, (question) => new Promise((done) => setQ({ ...question, done }))];
}

export function Step({ dir, disabled, onClick }: { dir: 'prev' | 'next'; disabled: boolean; onClick: () => void }) {
  return (
    <button className="btn small ap-step" disabled={disabled} onClick={onClick} aria-label={dir === 'prev' ? 'Previous' : 'Next'}>
      <svg className="ap-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={dir === 'prev' ? 'M15 5l-7 7 7 7' : 'M9 5l7 7-7 7'} /></svg>
    </button>
  );
}

/** A document on the screen itself: every page fitted to the width, in its own scroller. Works the same on an iPad,
 *  where the browser's own PDF frame shows only the first page. */
export function DocPane({ url, image, name }: { url: string; image: boolean; name: string }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (image) return;
    let live = true;
    let opened: PDFDocumentProxy | null = null;
    openPdf(url).then((p) => { opened = p; if (live) setPdf(p); else void p.loadingTask.destroy(); }, (e) => { if (live) setError(/^(You may|The document)/.test(e?.message ?? '') ? e.message : 'This file can’t be shown here.'); });
    return () => { live = false; setPdf(null); if (opened) void opened.loadingTask.destroy(); };
  }, [url, image]);
  return (
    <div className="ap-pane" data-testid="doc-pane">
      <div className="ap-pane-body">
        {image ? <DocLink className="doc-img" href={url} title="Open the photo full size"><img src={url} alt="The uploaded photo" /></DocLink>
          : error ? <div className="ap-pane-msg">{error}</div>
          : pdf ? <PdfPages pdf={pdf} name={name} />
          : <div className="ap-pane-wait" aria-label="Opening the document" />}
      </div>
      <div className="ap-pane-foot"><span className="small muted">{pdf ? `${pdf.numPages} page${pdf.numPages === 1 ? '' : 's'}` : ''}</span><DocLink className="btn link small" href={url}>Full screen</DocLink></div>
    </div>
  );
}
