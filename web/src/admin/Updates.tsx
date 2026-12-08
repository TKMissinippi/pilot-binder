// Admin tools > Updates (server/src/routes/updates.ts): the newest version, what changed, and Install now or tonight.
// The updater on the server does the work (deploy/windows/update.ps1): a backup first, and the previous version put
// back by itself if the new one does not start.
import { useEffect, useState } from 'react';
import { api } from '../api';
import { fmt, fmtTime, Loading, useAction, useLoad } from '../ui';

type State = 'idle' | 'waiting' | 'downloading' | 'installing' | 'done' | 'rolledback' | 'failed';
interface Data {
  installed: string; hosted: boolean; present: boolean; newer: boolean; checkAsked: boolean;
  available: { checkedAt: string; source: string; latest: { version: string; publishedAt?: string; notes?: string } | null; error?: string } | null;
  status: { state: State; version?: string; from?: string; message?: string; at: string; finishedAt?: string } | null;
  request: { version: string; when: 'now' | 'tonight'; requestedBy: string; requestedAt: string } | null;
}

const ASK_IT = 'Please turn on the Pilot Binder updater on the server, so new versions can be installed from Admin tools > Updates. ' +
  'As administrator, in the install folder (usually D:\\PilotBinder) under app\\deploy\\windows, run: .\\pb.cmd update-key  (paste the read-only GitHub key we were given). ' +
  'The server needs to reach api.github.com and objects.githubusercontent.com over HTTPS. Details: docs/INSTALL.md, Updates.';

export function Updates() {
  const d = useLoad(() => api.get<Data>('/updates'));
  const { busy, err, run } = useAction();
  const [confirm, setConfirm] = useState(false);
  const [copied, setCopied] = useState(false);
  const busyState = !!d.data?.status && ['downloading', 'installing'].includes(d.data.status.state);
  const waitingNow = d.data?.request?.when === 'now' || d.data?.checkAsked;
  // While the updater is working (or about to), look again every 10 seconds. During the install the binder is
  // restarting and does not answer for a minute or two: keep the last answer on screen rather than an error.
  const [lost, setLost] = useState(false);
  useEffect(() => {
    if (!busyState && !waitingNow && !lost) return;
    const t = setInterval(() => { api.get<Data>('/updates').then((x) => { d.setData(x); setLost(false); }, () => setLost(true)); }, 10000);
    return () => clearInterval(t);
  }, [busyState, waitingNow, lost]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!d.data) return <><h1>Updates</h1><Loading error={d.error} /></>;
  const x = d.data;
  const latest = x.available?.latest;
  const ask = async (when: 'now' | 'tonight') => { setConfirm(false); if (await run(() => api.post('/updates/install', { version: latest!.version, when }))) d.reload(); };

  return (
    <>
      <div><h1>Updates</h1><div className="muted small">New versions of Pilot Binder. Binders, documents, settings and backups stay as they are.</div></div>
      <div className="flash ok" role="status" data-testid="installed"><span>Version <b>{x.installed}</b> is installed.</span></div>
      {err && <div className="flash err">{err}</div>}
      {lost && <div className="flash warn" role="status">The binder is restarting with the new version. This page carries on by itself.</div>}

      {x.hosted ? (
        <section className="card"><p className="small" style={{ margin: 0 }}>This test site updates itself each time a change is approved. Nothing to do here.</p></section>
      ) : !x.present ? (
        <section className="card col" style={{ gap: 8 }}>
          <b>Updates on this server are installed by IT</b>
          <p className="small" style={{ margin: 0 }}>To install them from here instead, IT turns on the updater once. It takes a few minutes.</p>
          <div className="row" style={{ gap: 8 }}>
            <button className="btn small" onClick={async () => { try { await navigator.clipboard.writeText(ASK_IT); setCopied(true); } catch { setCopied(false); } }}>{copied ? 'Copied' : 'Copy a message for IT'}</button>
            <details><summary className="tiny muted">Show it</summary><p className="small" style={{ margin: '6px 0 0' }}>{ASK_IT}</p></details>
          </div>
        </section>
      ) : (
        <>
          {x.status && busyState && (
            <section className="card col" style={{ gap: 6 }} data-testid="working">
              <b>{x.status.state === 'downloading' ? `Downloading ${x.status.version}…` : `Installing ${x.status.version}…`}</b>
              <p className="small" style={{ margin: 0 }}>A backup is taken first. The binder is unavailable for about 5 minutes. If the new version does not start, the previous one is put back by itself.</p>
            </section>
          )}
          {x.request && !busyState && (
            <section className="card col" style={{ gap: 6 }} data-testid="requested">
              <b>{x.request.when === 'tonight' ? `${x.request.version} will be installed tonight, between 2 and 3 AM` : `${x.request.version} starts within 5 minutes`}</b>
              <div className="small muted">Asked by {x.request.requestedBy}, {fmtTime(x.request.requestedAt)}.</div>
              <div><button className="btn small" disabled={busy} onClick={async () => { if (await run(() => api.del('/updates/request'))) d.reload(); }}>Cancel</button></div>
            </section>
          )}
          {x.status && !busyState && ['done', 'rolledback', 'failed'].includes(x.status.state) && x.status.finishedAt && (
            <div className={`flash ${x.status.state === 'done' ? 'ok' : 'err'}`} role="status" data-testid="last-result">
              <span>{x.status.state === 'done' ? `Updated to ${x.status.version} on ${fmtTime(x.status.finishedAt)}.` : x.status.message ?? `The update to ${x.status.version} did not go in.`}
              {x.status.state !== 'done' && <span className="small"> Nothing was lost. IT can see why in install.log on the server.</span>}</span>
            </div>
          )}
          {x.newer && latest && !x.request && !busyState && (
            <section className="card col" style={{ gap: 10 }} data-testid="newer">
              <div><h2 style={{ margin: 0 }}>Version {latest.version} is ready</h2>{latest.publishedAt && <div className="tiny muted">Published {fmt(latest.publishedAt.slice(0, 10))}</div>}</div>
              {latest.notes && <details open><summary className="small"><b>What changed</b></summary><div className="small" style={{ whiteSpace: 'pre-wrap', marginTop: 6 }}>{latest.notes}</div></details>}
              {!confirm ? (
                <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                  <button className="btn primary" disabled={busy} onClick={() => setConfirm(true)}>Install now</button>
                  <button className="btn" disabled={busy} onClick={() => ask('tonight')}>Install tonight</button>
                </div>
              ) : (
                <div className="col" style={{ gap: 8 }}>
                  <p className="small" style={{ margin: 0 }}>The binder will be unavailable for about 5 minutes, for everyone. A backup is taken first, and if the new version does not start, the previous one is put back by itself.</p>
                  <div className="row" style={{ gap: 8 }}>
                    <button className="btn primary" disabled={busy} onClick={() => ask('now')}>Yes, install {latest.version} now</button>
                    <button className="btn" onClick={() => setConfirm(false)}>Not now</button>
                  </div>
                </div>
              )}
            </section>
          )}
          {!x.newer && !x.request && !busyState && <section className="card"><b>Up to date.</b></section>}
          <div className="small muted row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {x.available?.error ? <span style={{ color: 'var(--bad)' }}>Could not check for updates: {x.available.error}</span> : x.available && <span>Last checked {fmtTime(x.available.checkedAt)}, from {x.available.source}.</span>}
            {x.checkAsked ? <span>Checking…</span> : <button className="btn small link" disabled={busy || busyState} onClick={async () => { if (await run(() => api.post('/updates/check', {}))) d.reload(); }}>Check now</button>}
          </div>
        </>
      )}
    </>
  );
}
