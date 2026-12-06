import type { MyBinder } from '../api';
import { navigate } from '../router';
import { Header, STATUS_LABEL, daysText, fmt, tone } from '../ui';

const RULE_TEXT: Record<string, string> = {
  recurrent: 'Renewed on a fixed cycle from the date you complete it.',
  medical: 'Set by your medical exam date, your age and your licence type (CAR 404.04).',
  document: 'Expires on the date printed on the document.',
  initial: 'Done once. It does not expire.',
  evidence: 'Kept on file. It does not expire.',
  confirm: 'The office is still confirming the renewal cycle for this item.',
};

export function ItemScreen({ binder, itemId, embedded }: { binder: MyBinder; itemId: number; embedded?: boolean }) {
  const i = binder.items.find((x) => x.itemId === itemId);
  if (!i) return <div className="screen"><Header title="Not found" back={() => navigate('/')} /><p>This item is not in your binder.</p></div>;
  return (
    <div className="screen">
      <Header title={i.name} back={embedded ? undefined : () => (history.length > 1 ? history.back() : navigate('/'))} />
      <section className={`hero small t-${tone(i.status)}`}>
        <div className="hero-title">{i.newDueBy ? 'New: not done yet' : STATUS_LABEL[i.status]}</div>
        {!i.expiresOn && i.newDueBy && <div className="hero-next">New: due by <b>{fmt(i.newDueBy)}</b></div>}
        {i.expiresOn && <div className="hero-next">Expires <b>{fmt(i.expiresOn)}</b> · {daysText(i.daysLeft)}</div>}
      </section>
      {i.description && <p className="item-description" data-testid="item-description">{i.description}</p>}
      <dl className="facts">
        <div><dt>Section</dt><dd>{i.section}</dd></div>
        <div><dt>Last completed</dt><dd>{fmt(i.completedOn)}</dd></div>
        <div><dt>Expires</dt><dd>{i.expiresOn ? fmt(i.expiresOn) : 'No expiry'}</dd></div>
        <div><dt>How the date is set</dt><dd>{RULE_TEXT[i.rule] ?? i.rule}</dd></div>
        {i.why && <div><dt>Why you have this</dt><dd>{Array.isArray(i.why) ? i.why.join(', ') : i.why}</dd></div>}
        {i.pending > 0 && <div><dt>Sent</dt><dd>{i.pending} document{i.pending === 1 ? '' : 's'} waiting for approval. The date above changes once it is approved.</dd></div>}
      </dl>
      {i.documentId && <a className="btn block" href={`/api/documents/${i.documentId}`} target="_blank" rel="noopener" data-testid="view-doc">View your document</a>}
      {i.by === 'office'
        ? <p className="muted small" data-testid="office-files">{i.completedOn
          ? 'Filed by the office or your training captain. You see its status and dates here; the record itself stays at the office.'
          : 'The office or your training captain files this after you complete it. Nothing for you to send.'}</p>
        : binder.canUpload && i.status !== 'na' && <button className="btn primary block big" onClick={() => navigate(`/scan?item=${i.itemId}`)}>Scan and send a new document</button>}
    </div>
  );
}
