// The last step of the scheduled full test run (.github/workflows/scheduled.yml):
//   1. adds a line to TEST-HISTORY.md on the test-history branch (newest first), so there is a plain record of
//      every run;
//   2. on a failure, opens an issue assigned to the repository owner (GitHub emails it), or comments on the one
//      already open; on a pass, closes that issue with a note.
// Environment (set by the workflow): RESULTS (the needs context as JSON), RUN_URL, OWNER, GH_TOKEN,
// GITHUB_REPOSITORY.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const results = JSON.parse(process.env.RESULTS ?? '{}');
const runUrl = process.env.RUN_URL ?? '';
const repo = process.env.GITHUB_REPOSITORY;
const token = process.env.GH_TOKEN;
const owner = process.env.OWNER;
const LABEL = 'scheduled-test-failure';
const NAMES = { ci: 'Tests (unit, end-to-end, phone and iPad)', security: 'Security', stress: 'Multi-user stress test' };

const jobs = Object.entries(results).map(([k, v]) => ({ key: k, name: NAMES[k] ?? k, result: v.result }));
const failed = jobs.filter((j) => j.result !== 'success' && j.result !== 'skipped');
const ok = failed.length === 0;
const when = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Winnipeg', dateStyle: 'medium', timeStyle: 'short' }).format(new Date());
const sha = (process.env.GITHUB_SHA ?? '').slice(0, 7);
console.log(`${ok ? 'PASSED' : 'FAILED'} ${when}: ${jobs.map((j) => `${j.key}=${j.result}`).join(' ')}`);

// ---------- 1. history ----------
const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
function recordHistory() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'history-'));
  const remote = `https://x-access-token:${token}@github.com/${repo}.git`;
  let exists = true;
  try { git(['clone', '--quiet', '--depth', '1', '--branch', 'test-history', remote, dir]); } catch { exists = false; }
  if (!exists) { git(['init', '--quiet', '-b', 'test-history', dir]); git(['remote', 'add', 'origin', remote], dir); }
  git(['config', 'user.name', 'github-actions[bot]'], dir);
  git(['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com'], dir);
  const file = path.join(dir, 'TEST-HISTORY.md');
  const head = ['# Scheduled test history', '', 'Every scheduled full test run on main, newest first (Winnipeg time). Details: click the run.', '',
    '| When | Result | Tests | Security | Stress | Commit | Run |', '|---|---|---|---|---|---|---|'];
  const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| When')) : [];
  const mark = (k) => ({ success: 'pass', failure: '**FAIL**', cancelled: 'cancelled', skipped: 'skipped' }[results[k]?.result] ?? results[k]?.result ?? '');
  const line = `| ${when} | ${ok ? 'pass' : '**FAIL**'} | ${mark('ci')} | ${mark('security')} | ${mark('stress')} | ${sha} | [run](${runUrl}) |`;
  fs.writeFileSync(file, [...head, line, ...old.slice(0, 999)].join('\n') + '\n');
  git(['add', 'TEST-HISTORY.md'], dir);
  git(['commit', '--quiet', '-m', `Scheduled run ${when}: ${ok ? 'pass' : 'FAIL'}`], dir);
  for (let i = 0; i < 3; i++) {
    try { git(['push', '--quiet', 'origin', 'test-history'], dir); return; } catch (e) {
      // Another run pushed first: start again from its copy.
      if (i === 2) throw e;
      git(['fetch', '--quiet', 'origin', 'test-history'], dir);
      git(['rebase', '--quiet', 'origin/test-history'], dir);
    }
  }
}

// ---------- 2. alert ----------
async function api(method, url, body) {
  const r = await fetch(`https://api.github.com${url}`, {
    method, headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'x-github-api-version': '2022-11-28' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok && r.status !== 422) throw new Error(`${method} ${url}: ${r.status} ${await r.text()}`);
  return r.status === 204 ? null : r.json();
}
async function alert() {
  await api('POST', `/repos/${repo}/labels`, { name: LABEL, color: 'd73a4a', description: 'A scheduled full test run on main failed' }); // 422 if it exists
  const open = await api('GET', `/repos/${repo}/issues?state=open&labels=${LABEL}&per_page=1`);
  const issue = open[0];
  const list = jobs.map((j) => `- ${j.result === 'success' ? 'passed' : j.result === 'skipped' ? 'skipped' : `**${j.result}**`}: ${j.name}`).join('\n');
  if (!ok) {
    const body = `The scheduled full test run on ${when} (Winnipeg time) failed.\n\n${list}\n\nRun, logs and reports: ${runUrl}\nCommit: ${sha}\n\nThis issue closes by itself when a later scheduled run passes.`;
    if (issue) await api('POST', `/repos/${repo}/issues/${issue.number}/comments`, { body: `Failed again.\n\n${body}` });
    else await api('POST', `/repos/${repo}/issues`, { title: `Scheduled tests failed: ${failed.map((j) => j.name).join(', ')}`, body, labels: [LABEL], assignees: owner ? [owner] : [] });
  } else if (issue) {
    await api('POST', `/repos/${repo}/issues/${issue.number}/comments`, { body: `The scheduled run on ${when} passed, so this is closed.\n\n${list}\n\n${runUrl}` });
    await api('PATCH', `/repos/${repo}/issues/${issue.number}`, { state: 'closed', state_reason: 'completed' });
  }
}

let problem = null;
try { recordHistory(); } catch (e) { problem = e; console.error(`Could not record the history: ${e.message}`); }
try { await alert(); } catch (e) { problem = e; console.error(`Could not raise or close the alert: ${e.message}`); }
// The run's own result shows the failure; this step fails only if it could not do its own job.
if (problem) process.exit(1);
