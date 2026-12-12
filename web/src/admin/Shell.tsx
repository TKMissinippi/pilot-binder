import { useEffect, useState } from 'react';
import { api, type Me } from '../api';
import { navigate, usePath } from '../router';
import { ROLE_LABEL } from '../ui';
import { Dashboard } from './Dashboard';
import { Library } from './Library';
import { BinderPage } from './Binder';
import { Approvals } from './Approvals';
import { Currency } from './Currency';
import { Reports } from './Reports';
import { Training } from './Training';
import { Integrations } from './Integrations';
import { Courses } from './Courses';
import { Tags } from './Tags';
import { Requirements } from './Requirements';
import { ValidityRules } from './ValidityRules';
import { BinderLayout } from './BinderLayout';
import { TrainingSetup } from './TrainingSetup';
import { Reminders } from './Reminders';
import { Users } from './Users';
import { AccessLevels } from './AccessLevels';
import { WhoCan } from './WhoCan';
import { Backscan } from './Backscan';
import { FormTemplates } from './FormTemplates';
import { Import } from './Import';
import { Settings } from './Settings';
import { AuditLog } from './AuditLog';
import { Recover } from './Recover';
import { CheckForm } from './CheckForm';
import { Health } from './Health';
import { GoLive } from './GoLive';
import { Updates } from './Updates';
import { AdminTools } from './AdminTools';
import { FormSigning } from './FormSigning';
import { Notices } from './Notices';
import { ReadingPage, MyReading } from './Reading';
import { Sent, needsYou, type SentEntry } from './Sent';
import { OfflineForms, OutboxBanner } from '../offline/OfflineForms';

// The left menu holds the screens people use every day. Setup and records screens live on the
// Admin tools page, grouped. To add a screen there, add a line with its group: it shows on that
// page, and its menu entry (Admin tools) and permissions work like any other screen.
export const GROUPS = ['People and access', 'Training', 'Getting records in', 'System'] as const;
type Group = (typeof GROUPS)[number];
interface Screen { path: string; label: string; roles: string[]; group?: Group; blurb?: string }
const ADMIN = ['admin'];
const ALL: Screen[] = [
  { path: '/', label: 'Dashboard', roles: ['admin', 'chief_pilot', 'training_captain', 'auditor'] },
  { path: '/library', label: 'Library', roles: ['admin', 'chief_pilot', 'training_captain', 'auditor'] },
  { path: '/approvals', label: 'Approval queue', roles: ['admin', 'chief_pilot', 'training_captain'] },
  { path: '/courses', label: 'Online courses', roles: ADMIN },
  { path: '/reading', label: 'Required reading', roles: ['admin', 'chief_pilot', 'auditor'] },
  // Shown in the menu only while something is asked of them, or they have manuals to read (see `mine` below).
  { path: '/my-reading', label: 'My reading', roles: ['admin', 'chief_pilot', 'training_captain'] },
  { path: '/signing', label: 'Forms to sign', roles: ['admin', 'chief_pilot', 'training_captain'] },
  { path: '/sent', label: 'Sent for approval', roles: ['admin', 'chief_pilot', 'training_captain'] },
  { path: '/offline', label: 'Offline forms', roles: ['admin', 'chief_pilot', 'training_captain'] },
  { path: '/notices', label: 'Notifications', roles: ['admin', 'chief_pilot', 'training_captain', 'auditor'] },
  { path: '/currency', label: 'Crew currency', roles: ['admin', 'chief_pilot', 'training_captain', 'auditor'] },
  { path: '/reports', label: 'Expiry reports', roles: ['admin', 'chief_pilot', 'training_captain', 'auditor'] },
  { path: '/reminders', label: 'Reminders', roles: ADMIN },
  { path: '/users', label: 'Users and access', roles: ADMIN, group: 'People and access', blurb: 'Invite staff and auditors, set roles, reset passwords. Pilots are onboarded from the Library.' },
  { path: '/access-levels', label: 'Access levels', roles: ADMIN, group: 'People and access', blurb: 'What each kind of access can do: who approves what, who enters records, who onboards pilots.' },
  { path: '/who-can', label: 'Who can do what', roles: ADMIN, group: 'People and access', blurb: 'Everyone and what their access lets them do, in one table. Print it or download a CSV for an audit.' },
  { path: '/tags', label: 'Tags and positions', roles: ADMIN, group: 'People and access', blurb: 'Fleets, bases and positions that decide what each pilot needs.' },
  { path: '/requirements', label: 'What each tag requires', roles: ADMIN, group: 'Training', blurb: 'Tick what each aircraft, seat, position or extra such as Medevac requires. Review who is affected before saving.' },
  { path: '/training', label: 'Licences, certificates and training', roles: ADMIN, group: 'Training', blurb: 'Licence and certificate types, training items, how long each lasts and who needs it.' },
  { path: '/binder-layout', label: 'Binder layout', roles: ADMIN, group: 'Training', blurb: 'Drag the sections, and the licences and documents in each, into the order every pilot\'s binder shows.' },
  { path: '/validity-rules', label: 'Validity rules', roles: ADMIN, group: 'Training', blurb: 'How long each item lasts: the fixed rules, and company rules you name, change and test on a date.' },
  { path: '/training-setup', label: 'Training setup', roles: ADMIN, group: 'Training', blurb: 'Export the whole training setup to a file, or import one from another binder (for example the beta).' },
  { path: '/integrations', label: 'AeroStudies training', roles: ADMIN, group: 'Training', blurb: 'Bring in completed courses from AeroStudies.' },
  { path: '/forms', label: 'Check form templates', roles: ADMIN, group: 'Training', blurb: 'Upload blank PDF check forms, name their fields and publish them for examiners.' },
  { path: '/import', label: 'Import spreadsheet', roles: ADMIN, group: 'Getting records in', blurb: 'Load pilots and dates from a spreadsheet.' },
  { path: '/backscan', label: 'Back-scan paper binders', roles: ADMIN, group: 'Getting records in', blurb: 'File scanned paper binders into the right sections.' },
  { path: '/settings', label: 'Admin settings', roles: ADMIN, group: 'System', blurb: 'What pilots can do, signing in, reminders, backups and storage.' },
  { path: '/audit', label: 'Audit log', roles: ADMIN, group: 'System', blurb: 'Every change, who made it and when.' },
  { path: '/recover', label: 'Bring back from a backup', roles: ADMIN, group: 'System', blurb: 'Put back one deleted or changed setting, tag or training rule from a backup.' },
  { path: '/go-live', label: 'Go-live checklist', roles: ADMIN, group: 'System', blurb: 'What must be in place before real pilot records go in: backups, key copies, the outside security test, tests on real phones.' },
  // The chief pilot sees it too (in the menu, having no Admin tools), to be the second person who checks the master key copies.
  { path: '/go-live', label: 'Go-live checklist', roles: ['chief_pilot'] },
  { path: '/updates', label: 'Updates', roles: ADMIN, group: 'System', blurb: 'New versions: see what changed and install them now or tonight. A backup is taken first.' },
  { path: '/health', label: 'Server health', roles: ADMIN, group: 'System', blurb: 'Every part of the install tested, with what to do when something is not green.' },
];
const TOOLS_PATH = '/admin-tools';


export function AdminShell({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  const path = usePath().split('?')[0];
  const screens = ALL.filter((n) => n.roles.includes(me.role));
  const tools = screens.filter((n) => n.group);
  // My reading: what this person must read and sign, and manuals; Required reading: overdue signatures (office).
  const [mine, setMine] = useState<{ toSign: number; any: boolean }>({ toSign: 0, any: false });
  const [readingLate, setReadingLate] = useState(0);
  const nav = [...screens.filter((n) => !n.group && (n.path !== '/my-reading' || mine.any || path.startsWith('/my-reading'))), ...(tools.length ? [{ path: TOOLS_PATH, label: 'Admin tools' }] : [])];
  const [waiting, setWaiting] = useState(0);
  const [toSign, setToSign] = useState(0);
  const [unread, setUnread] = useState(0);
  const countUnread = () => api.get<{ read_at: string | null; link: string | null }[]>('/my/notifications').then((r) => setUnread(r.filter((n) => !n.read_at && n.link).length), () => {});
  // Counts approval and form notices only: expiry reminders have their own tab and would drown the count.
  // Notices arrive without anyone navigating (a pilot sends something in), so the count is checked each minute too.
  useEffect(() => {
    void countUnread();
    const t = setInterval(() => { if (document.visibilityState === 'visible') void countUnread(); }, 60_000);
    return () => clearInterval(t);
  }, [path]);
  // What this person sent that was sent back and still needs them (Sent for approval).
  const [sentBack, setSentBack] = useState(0);
  const [sentTick, setSentTick] = useState(0);
  // AeroStudies courses the office assigned that are past their deadline (admins).
  const [lateCourses, setLateCourses] = useState(0);
  // On a phone the menu folds into one "Menu" button, so a page starts at the top of the screen.
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => { setMenuOpen(false); }, [path]);
  useEffect(() => {
    if (me.role === 'auditor') return;
    api.get<{ canApprove: boolean }[]>('/approvals').then((r) => setWaiting(r.filter((x) => x.canApprove).length), () => {});
    api.get<{ toSign: unknown[] }>('/forms/inbox').then((r) => setToSign(r.toSign.length), () => {});
    api.get<{ entries: SentEntry[] }>('/my/sent').then((r) => setSentBack(r.entries.filter((e) => needsYou(e)).length), () => {});
    if (me.roles.includes('admin')) api.get<{ late: number }>('/integrations/aerostudies/assignments/late').then((r) => setLateCourses(r.late), () => {});
    api.get<{ toSign: unknown[]; library: unknown[]; signed: unknown[] }>('/my/reading').then((r) => setMine({ toSign: r.toSign.length, any: r.toSign.length + r.library.length + r.signed.length > 0 }), () => {});
    if (me.roles.some((r) => r === 'admin' || r === 'chief_pilot')) api.get<{ totals: { overdue: number } }>('/reading').then((r) => setReadingLate(r.totals.overdue), () => {});
  }, [path, me.role, sentTick]);

  const section = path === '/' ? '/' : '/' + path.split('/')[1];
  const active = section === '/pilots' ? '/library' : section;
  const isTool = tools.some((t) => t.path === active);
  const pilotMatch = path.match(/^\/pilots\/(\d+)(\/check)?$/);

  let page;
  if (pilotMatch?.[2]) page = <CheckForm me={me} pilotId={Number(pilotMatch[1])} />;
  else if (pilotMatch) page = <BinderPage me={me} pilotId={Number(pilotMatch[1])} />;
  else switch (active) {
    case '/library': page = <Library me={me} />; break;
    case '/approvals': page = <Approvals me={me} />; break;
    case '/reading': page = <ReadingPage me={me} path={path} />; break;
    case '/my-reading': page = <MyReading />; break;
    case '/notices': page = <Notices onRead={() => void countUnread()} />; break;
    case '/currency': page = <Currency />; break;
    case '/reports': page = <Reports />; break;
    case '/training': page = <Training />; break;
    case '/integrations': page = <Integrations path={path} />; break;
    case '/courses': page = <Courses path={path} onChange={() => setSentTick((n) => n + 1)} />; break;
    case '/tags': page = <Tags />; break;
    case '/requirements': page = <Requirements />; break;
    case '/binder-layout': page = <BinderLayout />; break;
    case '/training-setup': page = <TrainingSetup />; break;
    case '/validity-rules': page = <ValidityRules />; break;
    case '/reminders': page = <Reminders />; break;
    case '/users': page = <Users me={me} />; break;
    case '/access-levels': page = <AccessLevels />; break;
    case '/who-can': page = <WhoCan />; break;
    case '/import': page = <Import />; break;
    case '/backscan': page = <Backscan path={path} />; break;
    case '/forms': page = <FormTemplates path={path} />; break;
    case '/signing': page = <FormSigning me={me} path={path} />; break;
    case '/offline': page = <OfflineForms me={me} />; break;
    case '/sent': page = <Sent me={me} path={path} onChange={() => setSentTick((n) => n + 1)} />; break;
    case '/settings': page = <Settings me={me} path={path} />; break;
    case '/audit': page = <AuditLog />; break;
    case '/recover': page = <Recover />; break;
    case TOOLS_PATH: page = <AdminTools tools={tools} groups={GROUPS} />; break;
    case '/health': page = <Health />; break;
    case '/go-live': page = <GoLive />; break;
    case '/updates': page = <Updates />; break;
    default: page = <Dashboard me={me} />;
  }
  const allowed = screens.some((n) => n.path === active) || (active === TOOLS_PATH && tools.length > 0) || !!pilotMatch;
  const lit = isTool ? TOOLS_PATH : active;

  return (
    <div className="shell">
      <nav className={`nav${menuOpen ? ' open' : ''}`} aria-label="Main">
        <div className="brand">
          <div className="brand-card"><img src="/missinippi-logo.png" alt="Missinippi Airways" /></div><b>PTR</b>
          <button className="menu-btn" aria-expanded={menuOpen} aria-controls="main-menu" onClick={() => setMenuOpen((o) => !o)} data-testid="menu-btn">
            <span>{menuOpen ? 'Close' : 'Menu'}</span>{!menuOpen && waiting + toSign + sentBack + unread > 0 && <span className="count">{waiting + toSign + sentBack + unread}</span>}<span aria-hidden="true">{menuOpen ? '✕' : '☰'}</span>
          </button>
        </div>
        <div className="nav-items" id="main-menu">
          {nav.map((n) => (
            <button key={n.path} className={(lit === n.path ? 'on' : '') + (n.path === TOOLS_PATH ? ' tools' : '')} aria-current={lit === n.path ? 'page' : undefined} onClick={() => navigate(n.path)}>
              <span>{n.label}</span>{n.path === '/approvals' && waiting > 0 && <span className="count">{waiting}</span>}{n.path === '/signing' && toSign > 0 && <span className="count">{toSign}</span>}{n.path === '/sent' && sentBack > 0 && <span className="count back" title="Sent back to you">{sentBack}</span>}{n.path === '/courses' && lateCourses > 0 && <span className="count back" title="Past their deadline">{lateCourses} late</span>}{n.path === '/reading' && readingLate > 0 && <span className="count back" title="Overdue signatures">{readingLate} late</span>}{n.path === '/my-reading' && mine.toSign > 0 && <span className="count">{mine.toSign}</span>}{n.path === '/notices' && unread > 0 && <span className="count" data-testid="unread-count">{unread}</span>}
            </button>
          ))}
          <button className="nav-signout" onClick={onSignOut}><span>Sign out</span></button>
        </div>
        <div className="foot" style={{ marginTop: 'auto', padding: '16px 8px 0', fontSize: 13, color: 'var(--nav-muted)' }}>
          <div style={{ color: 'var(--nav-ink)' }}>{me.name}</div>
          <div>{me.roles.filter((r) => r !== 'pilot' || me.roles.length === 1).map((r) => ROLE_LABEL[r] + (r === 'training_captain' && me.fleets.length ? ` · ${me.fleets.join(', ')}` : '')).join(', ')}</div>
          {me.pilotId != null && <a href="/pilot/" style={{ color: 'var(--nav-muted)', display: 'block', padding: '6px 0' }}>My own binder (pilot app)</a>}
          <button style={{ padding: 0, minHeight: 32, color: 'var(--nav-muted)', textDecoration: 'underline' }} onClick={onSignOut}>Sign out</button>
        </div>
      </nav>
      <main className="main">
        <OutboxBanner me={me} />
        {allowed && isTool && <button className="btn link tools-back" onClick={() => navigate(TOOLS_PATH)}>‹ Admin tools</button>}
        {allowed ? page : <div className="flash err">This page is for admins only.</div>}
      </main>
    </div>
  );
}
