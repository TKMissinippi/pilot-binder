// Admin tools > Updates (server/src/routes/updates.ts): the newest version, what changed, and Install now or tonight.
// The updater on the server does the work (deploy/windows/update.ps1): a backup first, and the previous version put
// back by itself if the new one does not start.
import { useEffect, useState } from 'react';
import { api } from '../api';
import { CopyForIt, fmtDay, fmtTime, Loading, useAction, useLoad } from '../ui';
import { Ico, Said } from './adminKit';

type State = 'idle' | 'waiting' | 'downloading' | 'installing' | 'done' | 'rolledback' | 'failed';
interface Data {
  installed: string; hosted: boolean; present: boolean; newer: boolean; checkAsked: boolean;
  available: { checkedAt: string; source: string; latest: { version: string; publishedAt?: string; notes?: string } | null; error?: string; installBlocked?: string } | null;
  status: { state: State; version?: string; from?: string; message?: string; at: string; finishedAt?: string } | null;
  request: { version: string; when: 'now' | 'tonight'; requestedBy: string; requestedAt: string } | null;
}

const ASK_IT = 'Please turn on the Pilot Binder updater on the server, so new versions can be installed from Admin tools > Updates. ' +
  'As administrator, in the install folder (usually D:\\PilotBinder) under app\\deploy\\windows, run: .\\pb.cmd update-key  (paste the read-only GitHub key we were given). ' +
  'The server needs to reach api.github.com and objects.githubusercontent.com over HTTPS. Details: docs/INSTALL.md, Updates.';

export function Updates() {
  const d = useLoad(() => api.get<Data>('/updates'));
  const { busy, err, setErr, run } = useAction();
  const [confirm, setConfirm] = useState(false);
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

  const failed = x.status && ['rolledback', 'failed'].includes(x.status.state) && !busyState;
  const last = x.status && !busyState && ['done', 'rolledback', 'failed'].includes(x.status.state) && x.status.finishedAt ? x.status : null;
  const tone = failed ? 'bad' : x.newer && x.present ? 'warn' : '';
  return (
    <>
      <h1>Updates</h1>
      <Said err={err} onErr={() => setErr(null)} />
      {lost && <div className="flash warn" role="status">PTR is restarting with the new version. This page carries on by itself.</div>}
      <section className="card adm-card">
        <div className="adm-state">
          <span className={`adm-seal ${tone}`}><Ico d={tone ? 'alert' : 'check'} size={22} /></span>
          <div className="grow" role="status" data-testid="installed">
            <b>Version {x.installed.replace('+main', '')} is installed</b>
            <span>{x.hosted ? 'This test site updates itself when a change is approved' : !x.present ? 'IT installs updates on this server'
              : x.available?.error ? `Couldn't check for updates: ${x.available.error}` : x.newer && latest ? `Version ${latest.version} is out` : x.available ? 'Up to date' : 'Not checked yet'}{x.present && x.available && !x.available.error && ` · checked ${fmtTime(x.available.checkedAt)}, ${x.available.source}`}</span>
          </div>
          {!x.hosted && !x.present && <CopyForIt text={ASK_IT} />}
          {x.present && !x.hosted && (x.checkAsked ? <span className="small muted">Checking…</span> : <button className="btn" disabled={busy || busyState} onClick={async () => { if (await run(() => api.post('/updates/check', {}))) d.reload(); }}>Check now</button>)}
        </div>
      </section>

      {x.present && !x.hosted && (
        <>
          {x.status && busyState && (
            <section className="card adm-card" data-testid="working"><div className="adm-state"><div className="grow">
              <b>{x.status.state === 'downloading' ? `Downloading ${x.status.version}…` : `Installing ${x.status.version}…`}</b><span>PTR is offline for about 5 minutes. A backup was made first.</span></div></div></section>
          )}
          {x.request && !busyState && (
            <section className="card adm-card" data-testid="requested"><div className="adm-state"><div className="grow">
              <b>{x.request.when === 'tonight' ? `${x.request.version} will be installed tonight, between 2 and 3 AM` : `${x.request.version} starts within 5 minutes`}</b><span>Asked by {x.request.requestedBy}, {fmtTime(x.request.requestedAt)}</span></div>
              <button className="btn" disabled={busy} onClick={async () => { if (await run(() => api.del('/updates/request'))) d.reload(); }}>Cancel</button></div></section>
          )}
          {last && (
            <div className={`flash ${last.state === 'done' ? 'ok' : 'err'}`} role="status" data-testid="last-result">
              <span>{last.state === 'done' ? `Updated to ${last.version} on ${fmtTime(last.finishedAt)}.` : `${last.message ?? `The update to ${last.version} did not go in.`} Nothing was lost. IT can see why in install.log on the server.`}</span>
            </div>
          )}
          {x.newer && latest && !x.request && !busyState && (
            <section className="card adm-card" data-testid="newer">
              <div className="adm-head"><div><h2>Version {latest.version} is ready</h2>{latest.publishedAt && <div className="small muted">Published {fmtDay(latest.publishedAt)}</div>}</div>
                {!x.available?.installBlocked && !confirm && <div className="row" style={{ gap: 8 }}><button className="btn" disabled={busy} onClick={() => ask('tonight')}>Install tonight</button><button className="btn primary" disabled={busy} onClick={() => setConfirm(true)}>Install now</button></div>}</div>
              <div className="adm-body">
                {x.available?.installBlocked && <p className="small" style={{ margin: 0 }} data-testid="install-blocked">{x.available.installBlocked}</p>}
                {confirm && !x.available?.installBlocked && (
                  <div className="flash warn"><span>PTR will be unavailable for about 5 minutes, for everyone. A backup is made first.</span>
                    <span className="row" style={{ gap: 8 }}><button className="btn small" onClick={() => setConfirm(false)}>Not now</button><button className="btn small primary" disabled={busy} onClick={() => ask('now')}>Install {latest.version} now</button></span></div>
                )}
                {latest.notes && <div><h3 style={{ marginBottom: 6 }}>What changed</h3><div className="adm-notes">{latest.notes}</div></div>}
              </div>
            </section>
          )}
        </>
      )}
    </>
  );
}
