// The Admin tools page: each group is a list of tools with a one-line status on the right. Tools that need
// an admin get an orange or red dot and are also listed first, under "Needs attention", with what to do.
import { api } from '../api';
import { navigate } from '../router';
import { useLoad } from '../ui';

export interface Tool { path: string; label: string; group?: string }
type Tone = 'ok' | 'warn' | 'bad' | null;
interface Status { text: string; tone: Tone; notes?: string[] }

// Simple line icons (24 x 24, stroke). A tool without one gets a plain dot.
const ICONS: Record<string, string> = {
  '/users': 'M16 19v-1a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v1M9 10a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7M22 19v-1a4 4 0 0 0-3-3.9M16 3.1a3.5 3.5 0 0 1 0 6.8',
  '/who-can': 'M3 4h18v16H3zM3 10h18M3 15h18M9 4v16',
  '/access-levels': 'M12 3l8 3v6c0 4.5-3.2 7.8-8 9-4.8-1.2-8-4.5-8-9V6zM9 12l2 2 4-4',
  '/reminders': 'M6 9a6 6 0 1 1 12 0c0 6 2 7 2 7H4s2-1 2-7M10 20h4',
  '/departments': 'M3 21h18M5 21V5a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v16M14 9h4a1 1 0 0 1 1 1v11M8 8h3M8 12h3M8 16h3',
  '/tags': 'M3 12V4a1 1 0 0 1 1-1h8l9 9-9 9zM7.5 7.5h.01',
  '/binder-layout': 'M4 4h16v4H4zM4 10h16v4H4zM4 16h16v4H4z',
  '/training-setup': 'M12 3v12M7 10l5 5 5-5M4 21h16',
  '/validity-rules': 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 6v6l4 2',
  '/requirements': 'M9 11l3 3 8-8M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9',
  '/training': 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5zM4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5',
  '/integrations': 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  '/forms': 'M9 3h6v3H9zM7 5H5v16h14V5h-2M8 12h8M8 16h5',
  '/import': 'M4 3h11l5 5v13H4zM14 3v6h6M8 13h8M8 17h8M12 11v8',
  '/backscan': 'M6 9V3h12v6M6 18H4v-7h16v7h-2M6 14h12v7H6z',
  '/settings': 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 3 15H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.2-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 9 4.6V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0 1.2 2.9H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1',
  '/audit': 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  '/recover': 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2',
  '/health': 'M3 12h4l3-8 4 16 3-8h4',
  '/updates': 'M12 3v12M7 10l5 5 5-5M4 19h16',
};

function Icon({ path }: { path: string }) {
  const d = ICONS[path];
  return (
    <span className="tool-icon" aria-hidden="true">
      {d ? <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg> : '•'}
    </span>
  );
}

const TONE_LABEL: Record<string, string> = { warn: 'Needs a look', bad: 'Needs attention' };

export function AdminTools({ tools, groups }: { tools: Tool[]; groups: readonly string[] }) {
  const st = useLoad(() => api.get<Record<string, Status>>('/admin-tools/status'));
  const status = st.data ?? {};
  const attention = tools
    .filter((t) => status[t.path]?.tone === 'bad' || status[t.path]?.tone === 'warn')
    .sort((a, b) => (status[a.path].tone === 'bad' ? 0 : 1) - (status[b.path].tone === 'bad' ? 0 : 1));

  return (
    <div className="col" style={{ gap: 20 }}>
      <h1>Admin tools</h1>
      {st.error && <div className="flash err">Couldn't load the status of each tool: {st.error}</div>}
      {attention.length > 0 && (
        <section className="card tool-list attention" aria-label="Needs attention">
          <h2>Needs attention</h2>
          {attention.map((t) => {
            const s = status[t.path];
            return (
              <button key={t.path} className="tool-row" onClick={() => navigate(t.path)}>
                <span className={`dot ${s.tone}`} aria-hidden="true" />
                <span className="tool-main"><b>{t.label}</b>
                  {(s.notes?.length ? s.notes : [s.text]).map((n) => <span key={n} className="small">{n}</span>)}
                </span>
                <span className="chev" aria-hidden="true">›</span>
              </button>
            );
          })}
        </section>
      )}
      {groups.map((g) => {
        // A tool listed under Needs attention is not listed again in its group (said once).
        const list = tools.filter((t) => t.group === g && !attention.includes(t));
        return list.length > 0 && (
          <section key={g} className="card tool-list" aria-label={g}>
            <h2>{g}</h2>
            {list.map((t) => {
              const s = status[t.path];
              return (
                <button key={t.path} className="tool-row" onClick={() => navigate(t.path)}>
                  <Icon path={t.path} />
                  <span className="tool-main"><b>{t.label}</b></span>
                  <span className={`tool-status${s?.tone ? ` ${s.tone}` : ''}`}>
                    {s?.tone && s.tone !== 'ok' && <span className={`dot ${s.tone}`} role="img" aria-label={TONE_LABEL[s.tone]} />}
                    {s ? s.text : st.data ? '' : '…'}
                  </span>
                  <span className="chev" aria-hidden="true">›</span>
                </button>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}
