// The app's icons: lines in the colour of the text around them. Drawn here, not text symbols, which come out as
// mismatched colour emoji on an iPhone.
import type { ReactNode } from 'react';

const PATHS = {
  status: <><circle cx="12" cy="12" r="9" /><path d="M8 12.5l2.7 2.7L16 9.8" /></>,
  binder: <><path d="M6.5 3.500H18A1.5 1.5 0 0 1 19.5 5v14a1.5 1.5 0 0 1-1.5 1.500H6.500z" /><path d="M6.5 3.500v17M4 7.500h3M4 12h3M4 16.500h3M10.5 8.500h5.500M10.5 12h3.5" /></>,
  scan: <><path d="M4 8V5.500A1.5 1.5 0 0 1 5.5 4H8M16 4h2.500A1.5 1.5 0 0 1 20 5.500V8M20 16v2.500a1.5 1.5 0 0 1-1.5 1.500H16M8 20H5.500A1.5 1.5 0 0 1 4 18.500V16" /><path d="M8.5 9h7M8.5 12h7M8.5 15h4.5" /></>,
  alerts: <><path d="M6 16.500V11a6 6 0 0 1 12 0v5.500l1.5 1.500h-15z" /><path d="M10 20.500a2.2 2.2 0 0 0 4 0" /></>,
  me: <><circle cx="12" cy="8.5" r="3.8" /><path d="M4.5 20c.9-3.7 3.9-5.8 7.5-5.800s6.6 2.1 7.5 5.8" /></>,
  camera: <><path d="M4 8.500A1.5 1.5 0 0 1 5.5 7h2.300l1.4-2.200h5.600L16.2 7h2.300A1.5 1.5 0 0 1 20 8.500v9a1.5 1.5 0 0 1-1.5 1.500h-13A1.5 1.5 0 0 1 4 17.500z" /><circle cx="12" cy="12.8" r="3.4" /></>,
  photos: <><rect x="4" y="5" width="16" height="14" rx="2" /><path d="M4.5 16.500l4.2-4.2 3.4 3.4 2.4-2.3 5 4.6" /><circle cx="15.2" cy="9.3" r="1.3" /></>,
  file: <><path d="M7 3.500h7L18.5 8v11A1.5 1.5 0 0 1 17 20.500H7A1.5 1.5 0 0 1 5.5 19V5A1.5 1.5 0 0 1 7 3.500z" /><path d="M13.5 3.800V8.500h4.7" /></>,
  read: <><path d="M12 6.500C10 5 7.2 4.5 4 4.800v13.400c3.2-.3 6 .2 8 1.7 2-1.5 4.8-2 8-1.700V4.800c-3.2-.3-6 .2-8 1.700zM12 6.500v13.4" /></>,
  sign: <><path d="M4.5 19.500l1-4L16 5a1.8 1.8 0 0 1 2.6 0l.4.400a1.8 1.8 0 0 1 0 2.600L8.5 18.500z" /><path d="M14 7l3 3M13 20h7" /></>,
  course: <><rect x="3.5" y="5" width="17" height="11.5" rx="1.8" /><path d="M8.5 20h7M10.5 8.300v5l4-2.500z" /></>,
  back: <><path d="M8.5 5L4.5 9l4 4" /><path d="M5 9h9.500a5 5 0 0 1 0 10H9" /></>,
  calendar: <><rect x="4" y="5.5" width="16" height="14.5" rx="2" /><path d="M4 10h16M8.5 3.500v4M15.5 3.500v4" /></>,
  clock: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7.500V12l3 2" /></>,
  check: <path d="M5 12.800l4.5 4.500L19 7.5" />,
  alert: <><path d="M12 4.500l8.5 15h-17z" /><path d="M12 10v4.500M12 17v.1" /></>,
  search: <><circle cx="11" cy="11" r="6" /><path d="M15.5 15.500L20 20" /></>,
  close: <path d="M6.5 6.500l11 11M17.5 6.500l-11 11" />,
  plus: <path d="M12 5.500v13M5.5 12h13" />,
  left: <path d="M14.5 5.500L8 12l6.5 6.5" />,
  right: <path d="M9.5 5.500L16 12l-6.5 6.5" />,
  out: <path d="M8 6.500h9.500V16M17 7L6.5 17.5" />,
  leave: <><path d="M10 4.500H6A1.5 1.5 0 0 0 4.5 6v12A1.5 1.5 0 0 0 6 19.500h4" /><path d="M14.5 8l4 4-4 4M18 12H9.5" /></>,
} satisfies Record<string, ReactNode>;
export type IconName = keyof typeof PATHS;

export const Icon = ({ i, w = 1.8 }: { i: IconName; w?: number }) => (
  <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={w} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{PATHS[i]}</svg>
);
/** The arrow at the end of a row that opens something. */
export const Chev = () => <span className="chev"><Icon i="right" w={2.2} /></span>;
/** An icon on a coloured tile, at the start of a row. */
export const Tile = ({ i, tone = 'navy' }: { i: IconName; tone?: 'navy' | 'bad' | 'warn' | 'ok' | 'info' | 'grey' }) => <span className={`tile t-${tone}`} aria-hidden="true"><Icon i={i} /></span>;
