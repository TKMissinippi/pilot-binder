import { useEffect, useState } from 'react';
import { InstallCard } from '../install/InstallGuide';
import { TourHost, TourOffer, startTour } from '../tour/Tour';
import { tourRole } from '../tour/steps';
import { api, type Me } from '../api';
import { navigate, usePath } from '../router';
import { ROLE_LABEL, BrandLockup } from '../ui';
import { Dashboard } from './Dashboard';
import { Library } from './Library';
import { BinderPage } from './Binder';
import { Approvals } from './Approvals';
import { Currency } from './Currency';
import { ItemCheck, Reports } from './Reports';
import { Training } from './Training';
import { Integrations } from './Integrations';
import { Courses } from './Courses';
import { Tags } from './Tags';
import { Departments } from './Departments';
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
import { Rotations } from './Rotations';
import { Calendar } from './Calendar';
import { Sent, needsYou, type SentEntry } from './Sent';
import { DraftBanner, OfflineForms, OutboxBanner } from '../offline/OfflineForms';

// The left menu holds the screens people use every day. Setup and records screens live on the
// Admin tools page, grouped. To add a screen there, add a line with its group: it shows on that
// page, and its menu entry (Admin tools) and permissions work like any other screen.
export const GROUPS = ['People and access', 'Training', 'Getting records in', 'System'] as const;
type Group = (typeof GROUPS)[number];
// A screen with a hub is not in the menu itself: it is a tab of that menu entry (Approval queue, Reports).
type Hub = '/approvals' | '/reports';
interface Screen { path: string; label: string; roles: string[]; group?: Group; hub?: Hub; tab?: string }
const ADMIN = ['admin'];
const ALL: Screen[] = [
  { path: '/', label: 'Dashboard', roles: ['admin', 'chief_pilot', 'training_captain', 'auditor'] },
  { path: '/library', label: 'Library', roles: ['admin', 'chief_pilot', 'training_captain', 'auditor'] },
  { path: '/calendar', label: 'Calendar', roles: ['admin', 'chief_pilot', 'training_captain', 'auditor'] },
  { path: '/approvals', label: 'Approval queue', roles: ['admin', 'chief_pilot', 'training_captain'], hub: '/approvals', tab: 'Waiting for you' },
  { path: '/signing', label: 'Forms to sign', roles: ['admin', 'chief_pilot', 'training_captain'], hub: '/approvals', tab: 'Forms to sign' },
  { path: '/sent', label: 'Sent for approval', roles: ['admin', 'chief_pilot', 'training_captain'], hub: '/approvals', tab: 'Sent by you' },
  { path: '/notices', label: 'Notifications', roles: ['admin', 'chief_pilot', 'training_captain', 'auditor'], hub: '/approvals', tab: 'Notifications' },
  { path: '/offline', label: 'Offline forms', roles: ['admin', 'chief_pilot', 'training_captain'], hub: '/approvals', tab: 'Offline forms' },
  { path: '/reports', label: 'Expiry reports', roles: ['admin', 'chief_pilot', 'training_captain', 'auditor'], hub: '/reports', tab: 'Expiry reports' },
  { path: '/currency', label: 'Crew currency', roles: ['admin', 'chief_pilot', 'training_captain', 'auditor'], hub: '/reports', tab: 'Crew currency' },
  { path: '/reports/items', label: 'Check items', roles: ['admin', 'chief_pilot', 'training_captain', 'auditor'], hub: '/reports', tab: 'Check items' },
  { path: '/rotations', label: 'Rotations', roles: ['admin', 'chief_pilot'] }, // and only if Access levels allows (me.can.rotations)
  { path: '/courses', label: 'Online courses', roles: ADMIN },
  { path: '/reading', label: 'Document library', roles: ['admin', 'chief_pilot', 'auditor'] },
  // Shown in the menu only while something is asked of them, or they have manuals to read (see `mine` below).
  { path: '/my-reading', label: 'My reading', roles: ['admin', 'chief_pilot', 'training_captain'] },
  { path: '/reminders', label: 'Reminders', roles: ADMIN, group: 'Training' },
  { path: '/users', label: 'Users and access', roles: ADMIN, group: 'People and access' },
  { path: '/access-levels', label: 'Access levels', roles: ADMIN, group: 'People and access' },
  { path: '/who-can', label: 'Who can do what', roles: ADMIN, group: 'People and access' },
  { path: '/departments', label: 'Departments', roles: ADMIN, group: 'People and access' },
  { path: '/tags', label: 'Tags and positions', roles: ADMIN, group: 'People and access' },
  { path: '/requirements', label: 'What each tag requires', roles: ADMIN, group: 'Training' },
  { path: '/training', label: 'Licences, certificates and training', roles: ADMIN, group: 'Training' },
  { path: '/binder-layout', label: 'Binder layout', roles: ADMIN, group: 'Training' },
  { path: '/validity-rules', label: 'Validity rules', roles: ADMIN, group: 'Training' },
  { path: '/training-setup', label: 'Training setup', roles: ADMIN, group: 'Training' },
  { path: '/integrations', label: 'AeroStudies training', roles: ADMIN, group: 'Training' },
  { path: '/forms', label: 'Check form templates', roles: ADMIN, group: 'Training' },
  { path: '/import', label: 'Import spreadsheet', roles: ADMIN, group: 'Getting records in' },
  { path: '/backscan', label: 'Back-scan paper binders', roles: ADMIN, group: 'Getting records in' },
  { path: '/settings', label: 'Admin settings', roles: ADMIN, group: 'System' },
  { path: '/audit', label: 'Audit log', roles: ADMIN, group: 'System' },
  { path: '/recover', label: 'Bring back from a backup', roles: ADMIN, group: 'System' },
  { path: '/go-live', label: 'Go-live checklist', roles: ADMIN, group: 'System' },
  // The chief pilot sees it too (in the menu, having no Admin tools), to be the second person who checks the master key copies.
  { path: '/go-live', label: 'Go-live checklist', roles: ['chief_pilot'] },
  { path: '/updates', label: 'Updates', roles: ADMIN, group: 'System' },
  { path: '/health', label: 'Server health', roles: ADMIN, group: 'System' },
];
const TOOLS_PATH = '/admin-tools';


const goHome = () => navigate('/');

export function AdminShell({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  const path = usePath().split('?')[0];
  const screens = ALL.filter((n) => n.roles.includes(me.role) && (n.path !== '/rotations' || me.can.rotations));
  const tools = screens.filter((n) => n.group);
  // My reading: what this person must read and sign, and manuals; Required reading: overdue signatures (office).
  const [mine, setMine] = useState<{ toSign: number; any: boolean }>({ toSign: 0, any: false });
  const [readingLate, setReadingLate] = useState(0);
  // Each hub is one menu entry, in the place of its first screen, opening the first of its tabs this person may see.
  const HUB_LABEL: Record<Hub, string> = { '/approvals': 'Approval queue', '/reports': 'Reports' };
  const hubTabs = (h: Hub) => screens.filter((n) => n.hub === h);
  const nav: { path: string; label: string; hub?: Hub }[] = [];
  for (const n of screens) {
    if (n.group) continue;
    if (n.hub) { if (!nav.some((x) => x.hub === n.hub)) { const first = hubTabs(n.hub)[0]; nav.push({ path: first.path, label: first.path === n.hub ? HUB_LABEL[n.hub] : first.label, hub: n.hub }); } continue; }
    if (n.path === '/my-reading' && !(mine.any || path.startsWith('/my-reading'))) continue;
    nav.push(n);
  }
  if (tools.length) nav.push({ path: TOOLS_PATH, label: 'Admin tools' });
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
  const role = tourRole(me.role);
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

  const section = path === '/' ? '/' : path === '/reports/items' ? path : '/' + path.split('/')[1];
  const active = section === '/pilots' ? '/library' : section;
  const hub = screens.find((n) => n.path === active)?.hub;
  const isTool = tools.some((t) => t.path === active);
  const pilotMatch = path.match(/^\/pilots\/(\d+)(\/check)?$/);

  let page;
  if (pilotMatch?.[2]) page = <CheckForm me={me} pilotId={Number(pilotMatch[1])} />;
  else if (pilotMatch) page = <BinderPage me={me} pilotId={Number(pilotMatch[1])} />;
  else switch (active) {
    case '/library': page = <Library me={me} />; break;
    case '/rotations': page = <Rotations />; break;
    case '/calendar': page = <Calendar me={me} />; break;
    case '/approvals': page = <Approvals me={me} />; break;
    case '/reading': page = <ReadingPage me={me} path={path} />; break;
    case '/my-reading': page = <MyReading />; break;
    case '/notices': page = <Notices onRead={() => void countUnread()} />; break;
    case '/currency': page = <Currency />; break;
    case '/reports': page = <Reports />; break;
    case '/reports/items': page = <><h1>Check items</h1><ItemCheck /></>; break;
    case '/training': page = <Training />; break;
    case '/integrations': page = <Integrations path={path} />; break;
    case '/courses': page = <Courses path={path} onChange={() => setSentTick((n) => n + 1)} />; break;
    case '/departments': page = <Departments />; break;
    case '/tags': page = <Tags />; break;
    case '/requirements': page = <Requirements />; break;
    case '/binder-layout': page = <BinderLayout />; break;
    case '/training-setup': page = <TrainingSetup />; break;
    case '/validity-rules': page = <ValidityRules />; break;
    case '/reminders': page = <Reminders path={path} />; break;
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
  const tabCount: Record<string, number> = { '/approvals': waiting, '/signing': toSign, '/sent': sentBack, '/notices': unread };
  const approvalsCount = waiting + toSign + sentBack + unread;

  return (
    <div className="shell">
      <nav className={`nav${menuOpen ? ' open' : ''}`} aria-label="Main">
        <div className="brand">
          <div className="brand-card"><BrandLockup /></div>
          <button className="menu-btn" aria-expanded={menuOpen} aria-controls="main-menu" onClick={() => setMenuOpen((o) => !o)} data-testid="menu-btn">
            <span>{menuOpen ? 'Close' : 'Menu'}</span>{!menuOpen && waiting + toSign + sentBack + unread > 0 && <span className="count">{waiting + toSign + sentBack + unread}</span>}<span aria-hidden="true">{menuOpen ? '✕' : '☰'}</span>
          </button>
        </div>
        <div className="nav-items" id="main-menu">
          {nav.map((n) => (
            <button key={n.path} data-tour={n.hub ?? n.path} className={((n.hub ? hub === n.hub : lit === n.path) ? 'on' : '') + (n.path === TOOLS_PATH ? ' tools' : '')} aria-current={(n.hub ? hub === n.hub : lit === n.path) ? 'page' : undefined} onClick={() => navigate(n.path)}>
              <span>{n.label}</span>{n.hub === '/approvals' && approvalsCount > 0 && <span className="count" data-testid="approvals-count">{approvalsCount}</span>}{n.path === '/courses' && lateCourses > 0 && <span className="count back" title="Past their deadline">{lateCourses} late</span>}{n.path === '/reading' && readingLate > 0 && <span className="count back" title="Overdue signatures">{readingLate} late</span>}{n.path === '/my-reading' && mine.toSign > 0 && <span className="count">{mine.toSign}</span>}
            </button>
          ))}
          {role && <button className="nav-tour" data-tour="replay" onClick={startTour}><span>Show me around</span></button>}
          <button className="nav-signout" onClick={onSignOut}><span>Sign out</span></button>
        </div>
        <div className="foot" style={{ marginTop: 'auto', padding: '16px 8px 0', fontSize: 13, color: 'var(--nav-muted)' }}>
          <div style={{ color: 'var(--nav-ink)' }}>{me.name}</div>
          <div>{me.roles.filter((r) => r !== 'pilot' || me.roles.length === 1).map((r) => ROLE_LABEL[r] + (r === 'training_captain' && me.fleets.length ? ` · ${me.fleets.join(', ')}` : '')).join(', ')}</div>
          {me.pilotId != null && <a href="/pilot/" data-tour="own-binder" style={{ color: 'var(--nav-muted)', display: 'block', padding: '6px 0' }}>My own binder (pilot app)</a>}
          {role && <button data-tour="replay" style={{ padding: 0, minHeight: 32, color: 'var(--nav-muted)', textDecoration: 'underline', display: 'block' }} onClick={startTour}>Show me around</button>}
          <button style={{ padding: 0, minHeight: 32, color: 'var(--nav-muted)', textDecoration: 'underline' }} onClick={onSignOut}>Sign out</button>
        </div>
      </nav>
      <main className="main">
        {/* Installing is for the people who work in PTR every day, not an auditor's visit. */}
        {path === '/' && me.roles.some((r) => r === 'admin' || r === 'chief_pilot' || r === 'training_captain') && <InstallCard app="PTR" />}
        {path === '/' && role && <TourOffer userId={me.id} />}
        <OutboxBanner me={me} />
        <DraftBanner userId={me.id} mode="online" />
        {allowed && isTool && <button className="btn link tools-back" onClick={() => navigate(TOOLS_PATH)}>‹ Admin tools</button>}
        {allowed && hub && hubTabs(hub).length > 1 && (
          <div className="chips hub-tabs no-print" role="tablist" aria-label={HUB_LABEL[hub]}>
            {hubTabs(hub).map((t) => (
              <button key={t.path} role="tab" aria-selected={active === t.path} className={`chip ${active === t.path ? 'on' : ''}`} onClick={() => navigate(t.path)}>
                {t.tab}{tabCount[t.path] > 0 && <span className={`count${t.path === '/sent' ? ' back' : ''}`} data-testid={t.path === '/notices' ? 'unread-count' : undefined}>{tabCount[t.path]}</span>}
              </button>
            ))}
          </div>
        )}
        {allowed ? page : <div className="flash err">This page is for admins only.</div>}
      </main>
      {/* The tour for this person's role; auditors have none. */}
      <TourHost userId={me.id} role={role} home={goHome} />
    </div>
  );
}
