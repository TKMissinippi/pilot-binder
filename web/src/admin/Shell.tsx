import { useCallback, useEffect, useRef, useState } from 'react';
import { InstallCard } from '../install/InstallGuide';
import { TourHost } from '../tour/Tour';
import { tourRole } from '../tour/steps';
import { api, type Me } from '../api';
import { navigate, usePath } from '../router';
import { ROLE_LABEL, BrandLockup } from '../ui';
import { AdminTools } from './AdminTools';
import { AdminTrail } from './adminKit';
import { NavIcon } from './navIcons';
import { FindBox } from './FindBox';
import { sentDone } from './Sent';
import { isPilotPage, pageAt, sectionOf } from './screens';
import { screen } from '../screen';
import { listDrafts, onDraftsChange } from '../offline/drafts';
import { onVaultChange, outboxCount } from '../offline/vault';

// The left menu holds the screens people use every day, under three headings (Day): what needs them today, the
// records themselves, and planned training. Setup and records screens live on the
// Admin tools page, grouped. To add a screen there, add a line with its group (and its page in screens.tsx): it shows on
// that page, and its menu entry (Admin tools) and permissions work like any other screen.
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

// The numbers beside the menu, from one request (server/src/routes/menuCounts.ts says what each one is).
interface Counts { unread: number; approvals: number; toSign: number; sentBack: string[]; reading: number; readingLate: number; coursesLate: number }
const NONE: Counts = { unread: 0, approvals: 0, toSign: 0, sentBack: [], reading: 0, readingLate: 0, coursesLate: 0 };

// Check forms still on this device: signed offline and not sent, or started and not signed. Their code (the whole
// check form) is loaded only when there is one.
const OutboxBanner = screen(() => import('../offline/OfflineForms'), 'OutboxBanner', { quiet: true });
const DraftBanner = screen(() => import('../offline/OfflineForms'), 'DraftBanner', { quiet: true });
function FormsOnDevice({ me }: { me: Me }) {
  const [any, setAny] = useState(false);
  useEffect(() => {
    let live = true;
    const look = () => { void Promise.all([outboxCount(me.id), listDrafts(me.id, 'online')]).then(([o, d]) => { if (live && (o.mine > 0 || d.length > 0)) setAny(true); }, () => {}); };
    look();
    const off = [onVaultChange(look), onDraftsChange(look)];
    return () => { live = false; off.forEach((f) => f()); };
  }, [me.id]);
  return any && <><OutboxBanner me={me} /><DraftBanner userId={me.id} mode="online" /></>;
}

const goHome = () => navigate('/');
const tourSeen = () => { void api.post('/me/tour-seen').catch(() => { /* it plays once more next time: harmless */ }); };

export function AdminShell({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  const path = usePath().split('?')[0];
  const screens = ALL.filter((n) => n.roles.includes(me.role) && (n.path !== '/rotations' || me.can.rotations));
  const tools = screens.filter((n) => n.group);
  const [counts, setCounts] = useState<Counts>(NONE);
  const asked = useRef(0);
  const recount = useCallback(() => {
    const n = ++asked.current; // an older answer arriving late never replaces a newer one
    api.get<Counts>('/menu-counts').then((r) => { if (n === asked.current) setCounts(r); }, () => {});
  }, []);
  const { unread, approvals: waiting, toSign, readingLate, coursesLate: lateCourses } = counts;
  // What this person sent that was sent back, without those they marked done on this device (Sent for approval).
  const done = sentDone();
  const sentBack = counts.sentBack.filter((k) => !done.includes(k)).length;
  // Each hub is one menu entry, in the place of its first screen, opening the first of its tabs this person may see.
  const HUB_LABEL: Record<Hub, string> = { '/approvals': 'Approvals', '/signing': 'Check forms', '/reports': 'Reports' };
  const hubTabs = (h: Hub) => screens.filter((n) => n.hub === h);
  const nav: { path: string; label: string; hub?: Hub; day?: Day }[] = [];
  for (const n of screens) {
    if (n.group) continue;
    if (n.hub) { if (!nav.some((x) => x.hub === n.hub)) { const first = hubTabs(n.hub)[0]; nav.push({ path: first.path, label: HUB_LABEL[n.hub], hub: n.hub, day: n.day }); } continue; }
    if (n.path === '/my-reading' && !counts.reading) continue;
    nav.push(n);
  }
  // Someone who doesn't manage the company's memos and manuals still reads them.
  if (me.role === 'training_captain' && !counts.reading) nav.push({ path: '/my-reading', label: 'Memos and manuals', day: 'Company' });
  // Screens with no heading (the chief pilot's go-live checklist) and Admin tools sit at the end.
  if (tools.length) nav.push({ path: TOOLS_PATH, label: 'Admin tools' });
  // Asked again when another screen opens, and each minute while the page is in view: a pilot sends something in without
  // anyone here navigating. (Those minute checks don't keep a session going, see activity.ts.)
  useEffect(() => {
    recount();
    const look = () => { if (document.visibilityState === 'visible') recount(); };
    const t = setInterval(look, 60_000);
    return () => clearInterval(t);
  }, [path, recount]);
  // On a phone the menu folds into one "Menu" button, so a page starts at the top of the screen.
  const [menuOpen, setMenuOpen] = useState(false);
  const role = tourRole(me.role);
  useEffect(() => { setMenuOpen(false); }, [path]);
  // A page that settles something without going anywhere (Approvals) says so, and the menu's numbers follow.
  useEffect(() => {
    window.addEventListener('pb:counts', recount);
    return () => window.removeEventListener('pb:counts', recount);
  }, [recount]);

  const active = sectionOf(path);
  const hub = screens.find((n) => n.path === active)?.hub;
  const isTool = tools.some((t) => t.path === active);

  const page = active === TOOLS_PATH ? <AdminTools tools={tools} groups={GROUPS} /> : pageAt({ me, path, recount });
  const allowed = screens.some((n) => n.path === active) || (active === TOOLS_PATH && tools.length > 0) || isPilotPage(path);
  const lit = isTool ? TOOLS_PATH : active;
  const tabCount: Record<string, number> = { '/approvals': waiting, '/signing': toSign, '/sent': sentBack };
  const count: Record<string, { n: number; text?: string; late?: boolean; id?: string; title?: string }> = {
    '/approvals': { n: waiting + sentBack, id: 'approvals-count' },
    '/signing': { n: toSign },
    '/notices': { n: unread, id: 'unread-count' },
    '/courses': { n: lateCourses, text: `${lateCourses} late`, late: true, title: 'Past their deadline' },
    '/reading': { n: readingLate, text: `${readingLate} late`, late: true, title: 'Overdue signatures' },
    '/my-reading': { n: counts.reading },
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
        <FormsOnDevice me={me} />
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
