// Admin tools > Departments. A department is a group of jobs; people are in it because of their job. Add, rename
// and remove departments, add jobs and move them, all here (server: lib/departments.ts).
import { useState } from 'react';
import { api } from '../api';
import { navigate } from '../router';
import { Flash, Loading, Modal, useAction, useLoad } from '../ui';

interface Job { id: number; name: string; people: number }
interface Dept { id: number; name: string; people: number; documents: number; jobs: Job[] }
interface View { departments: Dept[]; unplaced: Job[] }
const HEAD = <thead><tr><th>Job</th><th>People</th><th>Department</th></tr></thead>;
const people = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`;

export function Departments() {
  const v = useLoad(() => api.get<View>('/departments'));
  const [flash, setFlash] = useState<string | null>(null);
  const [naming, setNaming] = useState<Dept | 'new' | null>(null);
  const [removing, setRemoving] = useState<Dept | null>(null);
  const { busy, err, run } = useAction();
  if (!v.data) return <Loading error={v.error} />;
  const { departments, unplaced } = v.data;
  const done = (msg: string) => { setFlash(msg); v.reload(); };

  async function move(job: Job, to: string) {
    const departmentId = to ? Number(to) : null;
    const r = await run(() => api.put(`/departments/jobs/${job.id}`, { departmentId }));
    if (r) done(departmentId ? `${job.name} moved to ${departments.find((d) => d.id === departmentId)?.name}.` : `${job.name} is in no department now.`);
  }
  async function remove() {
    const d = removing!;
    const r = await run(() => api.del(`/departments/${d.id}`));
    setRemoving(null);
    if (r) done(`${d.name} removed.`);
  }

  const JobRow = ({ job, dept }: { job: Job; dept: Dept | null }) => (
    <tr data-testid={`job-${job.name}`}>
      <td style={{ verticalAlign: 'middle' }}><b>{job.name}</b></td>
      <td className="small muted" style={{ verticalAlign: 'middle', width: 120 }}>{people(job.people)}</td>
      <td className="field" style={{ display: 'table-cell', width: 240 }}>
        <select style={{ width: '100%' }} aria-label={`Department for ${job.name}`} value={dept?.id ?? ''} disabled={busy} onChange={(e) => move(job, e.target.value)}>
          {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          <option value="">No department</option>
        </select>
      </td>
    </tr>
  );

  return (
    <>
      <div className="row between">
        <h1>Departments</h1>
        <button className="btn primary" onClick={() => setNaming('new')}>+ Add department</button>
      </div>
      <p className="muted" style={{ margin: 0 }}>A department is a group of jobs. People are in a department because of their job, so moving a job moves its people. Memos and documents can be sent to a whole department.</p>
      <Flash msg={flash} onClose={() => setFlash(null)} />
      {err && <div className="flash err">{err}</div>}
      {departments.map((d) => (
        <section key={d.id} className="card col" data-testid={`dept-${d.name}`}>
          <div className="row between">
            <h2 style={{ margin: 0 }}>{d.name} <span className="small muted" style={{ fontWeight: 400 }}>{people(d.people)}</span></h2>
            <div className="row" style={{ gap: 6 }}>
              <button className="btn small" onClick={() => setNaming(d)}>Rename</button>
              <button className="btn small danger" onClick={() => setRemoving(d)}>Remove</button>
            </div>
          </div>
          {d.jobs.length ? <table className="list">{HEAD}<tbody>{d.jobs.map((j) => <JobRow key={j.id} job={j} dept={d} />)}</tbody></table>
            : <div className="small muted">No jobs here yet.</div>}
          <AddJob dept={d} onDone={done} />
        </section>
      ))}
      {unplaced.length > 0 && (
        <section className="card col" data-testid="dept-none">
          <h2 style={{ margin: 0 }}>Jobs in no department</h2>
          <div className="small muted">People with only these jobs get what is sent to everyone, and nothing sent to a department.</div>
          <table className="list">{HEAD}<tbody>{unplaced.map((j) => <JobRow key={j.id} job={j} dept={null} />)}</tbody></table>
        </section>
      )}
      <p className="small muted">The training each job needs is set under <button className="btn link small" onClick={() => navigate('/requirements')}>What each tag requires</button>. To rename or delete a job, use <button className="btn link small" onClick={() => navigate('/tags')}>Tags and positions</button>.</p>
      {naming && <NameDepartment dept={naming === 'new' ? null : naming} onClose={() => setNaming(null)} onDone={(m) => { setNaming(null); done(m); }} />}
      {removing && (
        <Modal title={`Remove ${removing.name}?`} onClose={() => setRemoving(null)}>
          <p style={{ margin: 0 }}>{removing.jobs.length ? `Its ${removing.jobs.length === 1 ? 'job stays' : `${removing.jobs.length} jobs stay`}, in no department, and nobody loses a job or any training.` : 'It has no jobs, so nobody is affected.'}</p>
          <div className="row"><button className="btn danger" disabled={busy} onClick={remove}>Remove department</button><button className="btn" onClick={() => setRemoving(null)}>Cancel</button></div>
        </Modal>
      )}
    </>
  );
}

function AddJob({ dept, onDone }: { dept: Dept; onDone: (m: string) => void }) {
  const [name, setName] = useState('');
  const { busy, err, run } = useAction();
  async function add() {
    const n = name.trim();
    const r = await run(() => api.post('/departments/jobs', { name: n, departmentId: dept.id }));
    if (r) { setName(''); onDone(`${n} added to ${dept.name}.`); }
  }
  return (
    <form className="col" style={{ gap: 4 }} onSubmit={(e) => { e.preventDefault(); if (name.trim()) void add(); }}>
      <div className="row field" style={{ gap: 6, flexDirection: 'row' }}>
        <input aria-label={`New job in ${dept.name}`} placeholder="New job, such as Dispatcher" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} style={{ maxWidth: 280 }} />
        <button className="btn" disabled={busy || !name.trim()}>Add job</button>
      </div>
      {err && <div className="small" style={{ color: 'var(--bad, #b42318)' }}>{err}</div>}
    </form>
  );
}

function NameDepartment({ dept, onClose, onDone }: { dept: Dept | null; onClose: () => void; onDone: (m: string) => void }) {
  const [name, setName] = useState(dept?.name ?? '');
  const { busy, err, run } = useAction();
  async function save() {
    const n = name.trim();
    const r = await run(() => (dept ? api.patch(`/departments/${dept.id}`, { name: n }) : api.post('/departments', { name: n })));
    if (r) onDone(dept ? `${dept.name} is now ${n}.` : `${n} added. Now add or move jobs into it.`);
  }
  return (
    <Modal title={dept ? `Rename ${dept.name}` : 'Add a department'} onClose={onClose}>
      {err && <div className="flash err">{err}</div>}
      <form className="col" onSubmit={(e) => { e.preventDefault(); if (name.trim()) void save(); }}>
        <label className="field"><span>Name</span><input autoFocus value={name} maxLength={60} onChange={(e) => setName(e.target.value)} /></label>
        <div className="row"><button className="btn primary" disabled={busy || !name.trim()}>Save</button><button type="button" className="btn" onClick={onClose}>Cancel</button></div>
      </form>
    </Modal>
  );
}
