// Every office screen, by its address, each loaded when it is opened (../screen.tsx). To add a screen: a line here, and
// a line in the menu list in Shell.tsx. Hiding a screen protects nothing: the server checks every request itself.
import type { ReactNode } from 'react';
import type { Me } from '../api';
import { screen } from '../screen';
import { Opening } from '../ui';

export const AdminShell = screen(() => import('./Shell'), 'AdminShell', { wait: <Opening /> });

const Dashboard = screen(() => import('./Dashboard'), 'Dashboard');
const Library = screen(() => import('./Library'), 'Library');
const BinderPage = screen(() => import('./Binder'), 'BinderPage');
const CheckForm = screen(() => import('./CheckForm'), 'CheckForm');
const Approvals = screen(() => import('./Approvals'), 'Approvals');
const Currency = screen(() => import('./Currency'), 'Currency');
const Reports = screen(() => import('./Reports'), 'Reports');
const ItemCheck = screen(() => import('./ItemCheck'), 'ItemCheck');
const Training = screen(() => import('./Training'), 'Training');
const Integrations = screen(() => import('./Integrations'), 'Integrations');
const Courses = screen(() => import('./Courses'), 'Courses');
const Tags = screen(() => import('./Tags'), 'Tags');
const Departments = screen(() => import('./Departments'), 'Departments');
const Requirements = screen(() => import('./Requirements'), 'Requirements');
const ValidityRules = screen(() => import('./ValidityRules'), 'ValidityRules');
const BinderLayout = screen(() => import('./BinderLayout'), 'BinderLayout');
const TrainingSetup = screen(() => import('./TrainingSetup'), 'TrainingSetup');
const Reminders = screen(() => import('./Reminders'), 'Reminders');
const Users = screen(() => import('./Users'), 'Users');
const AccessLevels = screen(() => import('./AccessLevels'), 'AccessLevels');
const WhoCan = screen(() => import('./WhoCan'), 'WhoCan');
const Backscan = screen(() => import('./Backscan'), 'Backscan');
const FormTemplates = screen(() => import('./FormTemplates'), 'FormTemplates');
const Import = screen(() => import('./Import'), 'Import');
const Settings = screen(() => import('./Settings'), 'Settings');
const AuditLog = screen(() => import('./AuditLog'), 'AuditLog');
const Recover = screen(() => import('./Recover'), 'Recover');
const Health = screen(() => import('./Health'), 'Health');
const GoLive = screen(() => import('./GoLive'), 'GoLive');
const Updates = screen(() => import('./Updates'), 'Updates');
const FormSigning = screen(() => import('./FormSigning'), 'FormSigning');
const Notices = screen(() => import('./Notices'), 'Notices');
const ReadingPage = screen(() => import('./Reading'), 'ReadingPage');
const MyReading = screen(() => import('./Reading'), 'MyReading');
const Rotations = screen(() => import('./Rotations'), 'Rotations');
const Calendar = screen(() => import('./Calendar'), 'Calendar');
const Sent = screen(() => import('./Sent'), 'Sent');
const OfflineForms = screen(() => import('../offline/OfflineForms'), 'OfflineForms');

/** What a screen is given: who is signed in, the address, and a way to say the menu's numbers changed. */
export interface ScreenProps { me: Me; path: string; recount: () => void }
type Page = { of: { preload: () => void }; show: (p: ScreenProps) => ReactNode };

const PAGES: Record<string, Page> = {
  '/': { of: Dashboard, show: ({ me }) => <Dashboard me={me} /> },
  '/library': { of: Library, show: ({ me }) => <Library me={me} /> },
  '/rotations': { of: Rotations, show: () => <Rotations /> },
  '/calendar': { of: Calendar, show: ({ me }) => <Calendar me={me} /> },
  '/approvals': { of: Approvals, show: ({ me }) => <Approvals me={me} /> },
  '/reading': { of: ReadingPage, show: ({ me, path }) => <ReadingPage me={me} path={path} key="required" /> },
  '/documents': { of: ReadingPage, show: ({ me, path }) => <ReadingPage me={me} path={path} library key="library" /> },
  '/my-reading': { of: MyReading, show: () => <MyReading /> },
  '/notices': { of: Notices, show: ({ recount }) => <Notices onRead={recount} /> },
  '/currency': { of: Currency, show: () => <Currency /> },
  '/reports': { of: Reports, show: () => <Reports /> },
  '/reports/items': { of: ItemCheck, show: () => <><h1>Check items</h1><ItemCheck /></> },
  '/training': { of: Training, show: () => <Training /> },
  '/integrations': { of: Integrations, show: ({ path }) => <Integrations path={path} /> },
  '/courses': { of: Courses, show: ({ path, recount }) => <Courses path={path} onChange={recount} /> },
  '/departments': { of: Departments, show: () => <Departments /> },
  '/tags': { of: Tags, show: () => <Tags /> },
  '/requirements': { of: Requirements, show: () => <Requirements /> },
  '/binder-layout': { of: BinderLayout, show: () => <BinderLayout /> },
  '/training-setup': { of: TrainingSetup, show: () => <TrainingSetup /> },
  '/validity-rules': { of: ValidityRules, show: () => <ValidityRules /> },
  '/reminders': { of: Reminders, show: ({ path }) => <Reminders path={path} /> },
  '/users': { of: Users, show: ({ me }) => <Users me={me} /> },
  '/access-levels': { of: AccessLevels, show: () => <AccessLevels /> },
  '/who-can': { of: WhoCan, show: () => <WhoCan /> },
  '/import': { of: Import, show: () => <Import /> },
  '/backscan': { of: Backscan, show: ({ path }) => <Backscan path={path} /> },
  '/forms': { of: FormTemplates, show: ({ path }) => <FormTemplates path={path} /> },
  '/signing': { of: FormSigning, show: ({ me, path }) => <FormSigning me={me} path={path} /> },
  '/offline': { of: OfflineForms, show: ({ me }) => <OfflineForms me={me} /> },
  '/sent': { of: Sent, show: ({ me, path, recount }) => <Sent me={me} path={path} onChange={recount} /> },
  '/settings': { of: Settings, show: ({ me, path }) => <Settings me={me} path={path} /> },
  '/audit': { of: AuditLog, show: () => <AuditLog /> },
  '/recover': { of: Recover, show: () => <Recover /> },
  '/health': { of: Health, show: () => <Health /> },
  '/go-live': { of: GoLive, show: () => <GoLive /> },
  '/updates': { of: Updates, show: () => <Updates /> },
};

/** The screen an address belongs to: "/reading/12" is Required reading, and a person's binder belongs to Binders. */
export function sectionOf(path: string): string {
  const s = path === '/' || path === '/reports/items' ? path : `/${path.split('/')[1]}`;
  return s === '/pilots' ? '/library' : s;
}
const pilotAt = (path: string) => path.match(/^\/pilots\/(\d+)(\/check)?$/);
export const isPilotPage = (path: string) => !!pilotAt(path);

/** The page at an address. One nobody knows shows the Dashboard. */
export function pageAt(p: ScreenProps): ReactNode {
  const m = pilotAt(p.path);
  if (m?.[2]) return <CheckForm me={p.me} pilotId={Number(m[1])} />;
  if (m) return <BinderPage me={p.me} pilotId={Number(m[1])} />;
  return (PAGES[sectionOf(p.path)] ?? PAGES['/']).show(p);
}

/** Starts loading the office app and the screen at this address, while the server is still being asked who this is. */
export function preloadOffice(path: string) {
  AdminShell.preload();
  const m = pilotAt(path);
  (m?.[2] ? CheckForm : m ? BinderPage : (PAGES[sectionOf(path)] ?? PAGES['/']).of).preload();
}
