// The menu's icons: line drawings on a 24 x 24 grid, in the menu entry's own colour.
const D: Record<string, string> = {
  '/': 'M4 13h6V4H4zM14 20h6v-9h-6zM4 20h6v-3H4zM14 7h6V4h-6z',
  '/approvals': 'M20 12v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-6M4 12l2.5-7h11L20 12M4 12h4.5a3.5 3.5 0 0 0 7 0H20',
  '/notices': 'M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 21a2.2 2.2 0 0 0 4 0',
  '/library': 'M5 4h4v16H5zM9 4h4v16H9zM14.2 5.2l3.8-1 4 15.3-3.8 1z',
  '/signing': 'M14 3H6.5A1.5 1.5 0 0 0 5 4.5v15A1.5 1.5 0 0 0 6.5 21H11M14 3v5h5M14 3l5 5v2M14 20.5l.6-2.8 5-5 2.2 2.2-5 5z',
  '/reading': 'M4 5.5A1.5 1.5 0 0 1 5.5 4H10a2 2 0 0 1 2 2v14a1.6 1.6 0 0 0-1.6-1.6H4zM20 5.5A1.5 1.5 0 0 0 18.5 4H14a2 2 0 0 0-2 2v14a1.6 1.6 0 0 1 1.6-1.6H20z',
  '/reports': 'M4 20h16M7 16v-5M12 16V5M17 16V9',
  '/calendar': 'M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1M4 10h16M8 3v4M16 3v4',
  '/courses': 'M4 5h16v11H4zM9 20h6M12 16v4M10.5 8.2v4.6l4-2.3z',
  '/staff-portal': 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  '/admin-tools': 'M4 7h9M17 7h3M4 17h3M11 17h9M15 9.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4M9 19.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4',
  '/go-live': 'M9 11l3 3 8-8M20 12v7a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h9',
};
D['/my-reading'] = D['/reading'];
D['/rotations'] = D['/calendar'];
D['/documents'] = D['/reading'];

export function NavIcon({ path }: { path: string }) {
  return (
    <svg className="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={D[path] ?? 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8'} />
    </svg>
  );
}
