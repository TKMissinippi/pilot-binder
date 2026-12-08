// Sends the check forms signed with no signal, oldest first, once there is signal and their examiner is signed in.
// Each form carries its own id (made when it was signed), so a form sent twice is filed once: when the signal drops
// after the server took it but before the answer came back, sending it again just returns what the first send did.
import { api, ApiError } from '../api';
import { fmt } from '../ui';
import { readOutbox, removeFromOutbox, updateOutbox, type OutboxEntry } from './vault';

export interface Sent { form: string; pilot: string; text: string }
interface Answer { recordId: number | null; expiresOn?: string | null; final: boolean; waitingFor: string | null; approved?: boolean }

let running: Promise<{ sent: Sent[]; left: number; stopped: string | null }> | null = null;

/** Sends what waits. Stops at the first lost connection or sign-in problem; a form the server refuses stays, with
 *  the reason, for its examiner to read (it is a signed check: it is never thrown away on its own). */
export function flushOutbox() {
  return (running ??= (async () => {
    const sent: Sent[] = [];
    let stopped: string | null = null;
    try {
      const list = await readOutbox();
      for (const e of list) {
        try {
          const r = await api.post<Answer>('/forms/submissions', e.body);
          await removeFromOutbox(e.body.clientId);
          sent.push({ form: e.form, pilot: e.pilot, text: sentText(e, r) });
        } catch (err) {
          const st = err instanceof ApiError ? err.status : 0;
          if (st === 0 || st === 401 || st >= 500) { stopped = st === 401 ? 'Sign in to send them.' : 'No connection to the office yet.'; break; }
          await updateOutbox({ ...e, error: (err as Error).message, tries: (e.tries ?? 0) + 1 } satisfies OutboxEntry);
        }
      }
      return { sent, left: (await readOutbox()).length, stopped };
    } finally { running = null; }
  })());
}

function sentText(e: OutboxEntry, r: Answer) {
  if (!r.final) return `Step 1 is filed. The form now waits for ${r.waitingFor}, under Forms to sign.`;
  if (!r.recordId) return 'Filed in the binder as not passed. The expiry did not change.';
  return `Filed in the binder${r.expiresOn ? `, new expiry ${fmt(r.expiresOn)}` : ''}. ${r.approved ? 'Approved.' : 'Waiting in the approval queue.'}`;
}
