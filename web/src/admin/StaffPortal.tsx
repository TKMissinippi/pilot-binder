// What belongs to the company's staff portal rather than to training records: the crew schedule, and memos and manuals
// with nothing to sign. They are kept on this server, because they name staff, and the portal on the website only links
// to them (its tiles can open /rotations, /documents and /pilot/schedule). This page is the same door from this side.
import type { Me } from '../api';
import { navigate } from '../router';
import { NavIcon } from './navIcons';

export function StaffPortal({ me, schedule, library }: { me: Me; schedule: boolean; library: boolean }) {
  const url = me.settings.staffPortalUrl;
  const rows: { path: string; icon: string; label: string; text: string; own?: boolean }[] = [
    ...(schedule ? [{ path: '/rotations', icon: '/rotations', label: 'Crew schedule', text: 'Build the month, publish it and book rotation flights.' }] : []),
    ...(library ? [{ path: '/documents', icon: '/documents', label: 'Memos and manuals', text: 'Add or replace company documents people can open any time.' }] : []),
    ...(me.role !== 'auditor' ? [{ path: '/my-reading', icon: '/my-reading', label: 'Read memos and manuals', text: 'The ones sent to you, and what you have signed.' }] : []),
  ];
  return (
    <>
      <div className="row between">
        <h1>Staff portal</h1>
        {url ? <a className="btn primary" href={url} target="_blank" rel="noopener noreferrer">Open the staff portal ↗</a>
          : me.roles.includes('admin') && <button className="btn" onClick={() => navigate('/settings/portal')}>Add the portal's address</button>}
      </div>
      <section className="card tool-list" aria-label="Staff portal">
        {rows.map((r) => (
          <button key={r.path} className="tool-row portal-row" onClick={() => navigate(r.path)}>
            <span className="tool-icon"><NavIcon path={r.icon} /></span>
            <span className="tool-main"><b>{r.label}</b><span className="small muted">{r.text}</span></span>
            <span className="chev" aria-hidden="true">›</span>
          </button>
        ))}
      </section>
      <p className="small muted" style={{ margin: 0 }}>These are not training records, so they are not in the menu. A document someone must read and sign is one: those are under Required reading.</p>
    </>
  );
}
