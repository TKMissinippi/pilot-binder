import { useEffect, useState } from 'react';
import { api, type Me } from '../api';
import { navigate, usePath } from '../router';
import { ROLE_LABEL } from '../ui';
import { Dashboard } from './Dashboard';
import { Library } from './Library';
import { BinderPage } from './Binder';
import { Approvals } from './Approvals';
import { Currency } from './Currency';
import { Training } from './Training';
import { Integrations } from './Integrations';
import { Tags } from './Tags';
import { Reminders } from './Reminders';
import { Users } from './Users';
import { Backscan } from './Backscan';
import { FormTemplates } from './FormTemplates';
import { Import } from './Import';
import { Settings } from './Settings';
import { AuditLog } from './AuditLog';
import { CheckForm } from './CheckForm';

const ALL = [
  { path: '/', label: 'Dashboard', roles: ['admin', 'chief_pilot', 'training_captain', 'auditor'] },
  { path: '/library', label: 'Library', roles: ['admin', 'chief_pilot', 'training_captain', 'auditor'] },
  { path: '/approvals', label: 'Approval queue', roles: ['admin', 'chief_pilot', 'training_captain'] },
  { path: '/currency', label: 'Crew currency', roles: ['admin', 'chief_pilot', 'training_captain', 'auditor'] },
  { path: '/training', label: 'Training and qualifications', roles: ['admin'] },
  { path: '/integrations', label: 'AeroStudies training', roles: ['admin'] },
  { path: '/forms', label: 'Check form templates', roles: ['admin'] },
  { path: '/tags', label: 'Tags and positions', roles: ['admin'] },
  { path: '/reminders', label: 'Reminders', roles: ['admin'] },
  { path: '/users', label: 'Users and access', roles: ['admin'] },
  { path: '/import', label: 'Import spreadsheet', roles: ['admin'] },
  { path: '/backscan', label: 'Back-scan paper binders', roles: ['admin'] },
  { path: '/settings', label: 'Admin settings', roles: ['admin'] },
  { path: '/audit', label: 'Audit log', roles: ['admin'] },
];

export function AdminShell({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  const path = usePath().split('?')[0];
  const nav = ALL.filter((n) => n.roles.includes(me.role));
  const [waiting, setWaiting] = useState(0);
  useEffect(() => {
    if (me.role === 'auditor') return;
    api.get<{ canApprove: boolean }[]>('/approvals').then((r) => setWaiting(r.filter((x) => x.canApprove).length), () => {});
  }, [path, me.role]);

  const section = path === '/' ? '/' : '/' + path.split('/')[1];
  const active = section === '/pilots' ? '/library' : section;
  const pilotMatch = path.match(/^\/pilots\/(\d+)(\/check)?$/);

  let page;
  if (pilotMatch?.[2]) page = <CheckForm me={me} pilotId={Number(pilotMatch[1])} />;
  else if (pilotMatch) page = <BinderPage me={me} pilotId={Number(pilotMatch[1])} />;
  else switch (active) {
    case '/library': page = <Library me={me} />; break;
    case '/approvals': page = <Approvals me={me} />; break;
    case '/currency': page = <Currency />; break;
    case '/training': page = <Training />; break;
    case '/integrations': page = <Integrations />; break;
    case '/tags': page = <Tags />; break;
    case '/reminders': page = <Reminders />; break;
    case '/users': page = <Users me={me} />; break;
    case '/import': page = <Import />; break;
    case '/backscan': page = <Backscan path={path} />; break;
    case '/forms': page = <FormTemplates path={path} />; break;
    case '/settings': page = <Settings me={me} />; break;
    case '/audit': page = <AuditLog />; break;
    default: page = <Dashboard me={me} />;
  }
  const allowed = nav.some((n) => n.path === active) || !!pilotMatch;

  return (
    <div className="shell">
      <nav className="nav" aria-label="Main">
        <div className="brand"><div className="brand-card"><img src="/missinippi-logo.png" alt="Missinippi Airways" /></div><b>Pilot Binder</b></div>
        {nav.map((n) => (
          <button key={n.path} className={active === n.path ? 'on' : ''} aria-current={active === n.path ? 'page' : undefined} onClick={() => navigate(n.path)}>
            <span>{n.label}</span>{n.path === '/approvals' && waiting > 0 && <span className="count">{waiting}</span>}
          </button>
        ))}
        <div className="foot" style={{ marginTop: 'auto', padding: '16px 8px 0', fontSize: 13, color: 'var(--nav-muted)' }}>
          <div style={{ color: 'var(--nav-ink)' }}>{me.name}</div>
          <div>{ROLE_LABEL[me.role]}{me.fleet ? ` · ${me.fleet}` : ''}</div>
          <button style={{ padding: 0, minHeight: 32, color: 'var(--nav-muted)', textDecoration: 'underline' }} onClick={onSignOut}>Sign out</button>
        </div>
      </nav>
      <main className="main">{allowed ? page : <div className="flash err">This page is for admins only.</div>}</main>
    </div>
  );
}
