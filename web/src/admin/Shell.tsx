import { useEffect, useState } from 'react';
import { InstallCard } from '../install/InstallGuide';
import { TourHost } from '../tour/Tour';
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
import { AdminTrail } from './adminKit';
import { FormSigning } from './FormSigning';
import { Notices, tabOf, type Notice } from './Notices';
import { ReadingPage, MyReading } from './Reading';
import { Rotations } from './Rotations';
import { Calendar } from './Calendar';
import { NavIcon } from './navIcons';
import { FindBox } from './FindBox';
import { Sent, needsYou, type SentEntry } from './Sent';
import { DraftBanner, OfflineForms, OutboxBanner } from '../offline/OfflineForms';

// The left menu holds the screens people use every day, under three headings (Day): what needs them today, the
// records themselves, and planned training. Setup and records screens live on the
// Admin tools page, grouped. To add a screen there, add a line with its group: it shows on that
// page, and its menu entry (Admin tools) and permissions work like any other screen.
export const GROUPS = ['People and access', 'Training', 'Getting records in', 'System'] as const;
type Group = (typeof GROUPS)[number];
// The staff portal is on the company website: people sign in there and pick PTR. The crew schedule, and memos and
// manuals with nothing to sign, are not training records: they have their own heading, apart from the records, and the
// portal's tiles can open them directly (/rotations, /documents, /pilot/schedule).
// A screen with a hub is not in the menu itself: it is a tab of that menu entry (Approvals, Check forms, Reports).
type Hub = '/approvals' | '/signing' | '/reports';
type Day = 'Today' | 'Records' | 'Training' | 'Company';
interface Screen { path: string; label: string; roles: string[]; day?: Day; group?: Group; hub?: Hub; tab?: string }
const ADMIN = ['admin'];
const OFFICE = ['admin', 'chief_pilot', 'training_captain'], EVERY = [...OFFICE, 'auditor'];
const ALL: Screen[] = [
  { path: '/', label: 'Dashboard', roles: EVERY, day: 'Today' },
  { path: '/approvals', label: 'Approvals', roles: OFFICE, day: 'Today', hub: '/approvals', tab: 'Waiting for you' },
  { path: '/sent', label: 'Sent for approval', roles: OFFICE, day: 'Today', hub: '/approvals', tab: 'Sent by you' },
  { path: '/notices', label: 'Notifications', roles: EVERY, day: 'Today' },
  { path: '/library', label: 'Binders', roles: EVERY, day: 'Records' },
  { path: '/signing', label: 'Check forms', roles: OFFICE, day: 'Records', hub: '/signing', tab: 'Forms to sign' },
  { path: '/offline', label: 'Offline forms', roles: OFFICE, day: 'Records', hub: '/signing', tab: 'Offline forms' },
  { path: '/reading', label: 'Required reading', roles: ['admin', 'chief_pilot', 'auditor'], day: 'Records' },
  { path: '/reports', label: 'Expiry reports', roles: EVERY, day: 'Records', hub: '/reports', tab: 'Expiry reports' },
  { path: '/currency', label: 'Crew currency', roles: EVERY, day: 'Records', hub: '/reports', tab: 'Crew currency' },
  { path: '/reports/items', label: 'Check items', roles: EVERY, day: 'Records', hub: '/reports', tab: 'Check items' },
  { path: '/calendar', label: 'Calendar', roles: EVERY, day: 'Training' },
  { path: '/courses', label: 'Online courses', roles: ADMIN, day: 'Training' },
  // Shown in the menu only while something is waiting to be read and signed (see `mine` below).
  { path: '/my-reading', label: 'My reading', roles: OFFICE, day: 'Today' },
  { path: '/rotations', label: 'Crew schedule', roles: ['admin', 'chief_pilot'], day: 'Company' }, // and only if Access levels allows (me.can.rotations)
  { path: '/documents', label: 'Memos and manuals', roles: ['admin', 'chief_pilot', 'auditor'], day: 'Company' },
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
const DAYS: readonly Day[] = ['Today', 'Records', 'Training', 'Company'];


const goHome = () => navigate('/');
const tourSeen = () => { void api.post('/me/tour-seen').catch(() => { /* it plays once more next time: harmless */ }); };

export function AdminShell({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  const path = usePath().split('?')[0];
  const screens = ALL.filter((n) => n.roles.includes(me.role) && (n.path !== '/rotations' || me.can.rotations));
  const tools = screens.filter((n) => n.group);
  // My reading: what this person must read and sign; Required reading: overdue signatures (office).
  const [mine, setMine] = useState<{ toSign: number }>({ toSign: 0 });
  const [readingLate, setReadingLate] = useState(0);
  // Each hub is one menu entry, in the place of its first screen, opening the first of its tabs this person may see.
  const HUB_LABEL: Record<Hub, string> = { '/approvals': 'Approvals', '/signing': 'Check forms', '/reports': 'Reports' };
  const hubTabs = (h: Hub) => screens.filter((n) => n.hub === h);
  const nav: { path: string; label: string; hub?: Hub; day?: Day }[] = [];
  for (const n of screens) {
    if (n.group) continue;
    if (n.hub) { if (!nav.some((x) => x.hub === n.hub)) { const first = hubTabs(n.hub)[0]; nav.push({ path: first.path, label: HUB_LABEL[n.hub], hub: n.hub, day: n.day }); } continue; }
    if (n.path === '/my-reading' && !mine.toSign) continue;
    nav.push(n);
  }
  // Someone who doesn't manage the company's memos and manuals still reads them.
  if (me.role === 'training_captain' && !mine.toSign) nav.push({ path: '/my-reading', label: 'Memos and manuals', day: 'Company' });
  // Screens with no heading (the chief pilot's go-live checklist) and Admin tools sit at the end.
  if (tools.length) nav.push({ path: TOOLS_PATH, label: 'Admin tools' });
  const [waiting, setWaiting] = useState(0);
  const [toSign, setToSign] = useState(0);
  const [unread, setUnread] = useState(0);
  const countUnread = () => api.get<Notice[]>('/my/notifications').then((r) => setUnread(r.filter((n) => !n.read_at && tabOf(n) !== 'expiry').length), () => {});
  // Leaves out expiry reminders: they have their own tab and would drown the count.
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
    api.get<{ toSign: unknown[]; library: unknown[]; signed: unknown[] }>('/my/reading').then((r) => setMine({ toSign: r.toSign.length }), () => {});
    if (me.roles.some((r) => r === 'admin' || r === 'chief_pilot')) api.get<{ totals: { overdue: number } }>('/reading').then((r) => setReadingLate(r.totals.overdue), () => {});
  }, [path, me.role, sentTick]);
  // A page that settles something without going anywhere (Approvals) says so, and the menu's numbers follow.
  useEffect(() => {
    const again = () => { setSentTick((n) => n + 1); void countUnread(); };
    window.addEventListener('pb:counts', again);
    return () => window.removeEventListener('pb:counts', again);
  }, []);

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
    case '/reading': page = <ReadingPage me={me} path={path} key="required" />; break;
    case '/documents': page = <ReadingPage me={me} path={path} library key="library" />; break;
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
  const tabCount: Record<string, number> = { '/approvals': waiting, '/signing': toSign, '/sent': sentBack };
  const count: Record<string, { n: number; text?: string; late?: boolean; id?: string; title?: string }> = {
    '/approvals': { n: waiting + sentBack, id: 'approvals-count' },
    '/signing': { n: toSign },
    '/notices': { n: unread, id: 'unread-count' },
    '/courses': { n: lateCourses, text: `${lateCourses} late`, late: true, title: 'Past their deadline' },
    '/reading': { n: readingLate, text: `${readingLate} late`, late: true, title: 'Overdue signatures' },
    '/my-reading': { n: mine.toSign },
  };
  const everything = waiting + toSign + sentBack + unread;
  const [finding, setFinding] = useState(false);
  const entry = (n: { path: string; label: string; hub?: Hub }) => {
    const on = n.hub ? hub === n.hub : lit === n.path;
    const c = count[n.hub ?? n.path];
    return (
      <button key={n.path} data-tour={n.hub ?? n.path} className={on ? 'on' : ''} aria-current={on ? 'page' : undefined} onClick={() => navigate(n.path)}>
        <NavIcon path={n.hub ?? n.path} /><span className="nav-label">{n.label}</span>
        {c && c.n > 0 && <span className={`count${c.late ? ' back' : ''}`} title={c.title} data-testid={c.id}>{c.text ?? c.n}</span>}
      </button>
    );
  };

  return (
    <div className="shell">
      <nav className={`nav${menuOpen ? ' open' : ''}`} aria-label="Main">
        <div className="brand">
          <div className="brand-card"><BrandLockup /></div>
          <button className="menu-btn" aria-expanded={menuOpen} aria-controls="main-menu" onClick={() => setMenuOpen((o) => !o)} data-testid="menu-btn">
            <span>{menuOpen ? 'Close' : 'Menu'}</span>{!menuOpen && everything > 0 && <span className="count">{everything}</span>}<span aria-hidden="true">{menuOpen ? '✕' : '☰'}</span>
          </button>
        </div>
        <div className="nav-items" id="main-menu">
          <FindBox screens={[...nav, ...screens.filter((n) => n.group || (n.hub && n.path !== n.hub))]} onFinding={setFinding} />
          {!finding && DAYS.map((d) => {
            const list = nav.filter((n) => n.day === d);
            return list.length > 0 && <div key={d} className="nav-group" role="group" aria-label={d}><div className="nav-head" aria-hidden="true">{d}</div>{list.map(entry)}</div>;
          })}
          {!finding && nav.some((n) => !n.day) && <div className="nav-group nav-more">{nav.filter((n) => !n.day).map(entry)}</div>}
          {me.settings.staffPortalUrl && <a className="nav-portal" href={me.settings.staffPortalUrl}>‹ Back to the staff portal</a>}
          <button className="nav-signout" onClick={onSignOut}><span>Sign out</span></button>
        </div>
        <div className="foot" >
          <div className="foot-name">{me.name}</div>
          <div>{me.roles.filter((r) => r !== 'pilot' || me.roles.length === 1).map((r) => ROLE_LABEL[r] + (r === 'training_captain' && me.fleets.length ? ` · ${me.fleets.join(', ')}` : '')).join(', ')}</div>
          {me.pilotId != null && <a href="/pilot/" data-tour="own-binder">My own binder (pilot app)</a>}
          <button onClick={onSignOut}>Sign out</button>
        </div>
      </nav>
      <main className="main">
        {/* Installing is for the people who work in PTR every day, not an auditor's visit. */}
        {path === '/' && me.roles.some((r) => r === 'admin' || r === 'chief_pilot' || r === 'training_captain') && <InstallCard app="PTR" />}
        <OutboxBanner me={me} />
        <DraftBanner userId={me.id} mode="online" />
        {allowed && isTool && <AdminTrail path={active} home={TOOLS_PATH} />}
        {allowed && hub && hubTabs(hub).length > 1 && (
          <div className="tabs hub-tabs no-print" role="tablist" aria-label={HUB_LABEL[hub]}>
            {hubTabs(hub).map((t) => (
              <button key={t.path} role="tab" aria-selected={active === t.path} className={active === t.path ? 'on' : ''} onClick={() => navigate(t.path)}>
                {t.tab}{tabCount[t.path] > 0 && <span className={`count${t.path === '/sent' ? ' back' : ''}`} >{tabCount[t.path]}</span>}
              </button>
            ))}
          </div>
        )}
        {allowed ? page : <div className="flash err">This page is for admins only.</div>}
      </main>
      {/* The tour for this person's role, played once for someone new; auditors have none. */}
      <TourHost role={role} seen={!!me.tourSeen} onSeen={tourSeen} home={goHome} />
    </div>
  );
}
