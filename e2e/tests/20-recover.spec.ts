// Bringing one thing back from a backup without restoring everything: a deleted tag (with the pilot who held it
// and the training it drove), a pilot's tags, a training item and a setting changed by mistake.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { test, expect, ADMIN, STATE, serverEnv, pageAs, uniq } from '../lib';

const dist = path.resolve(STATE, '..', '..', 'server', 'dist', 'scripts');
const backupNow = () => execFileSync(process.execPath, [path.join(dist, 'backup.js')], { env: { ...process.env, ...serverEnv() }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

test('put back a deleted tag, a pilot\'s tags, a training item and a setting from a backup', async ({ browser }) => {
  test.setTimeout(120_000);
  const { page, api, errors } = await pageAs(browser, ADMIN);
  const tagName = uniq('Float rating');
  const tag = await api.post('/tags', { name: tagName, category: 'Qualification' });
  const sections = await api.get<any[]>('/sections');
  const item = await api.post('/training', { name: uniq('Float checkout'), sectionId: sections[10].id, rule: 'recurrent', months: 12, anyTags: [tag.id] });
  const pilots = await api.get<any[]>('/pilots');
  const [p1, p2] = pilots.filter((p) => p.status === 'active');
  const given = async (id: number) => (await api.get(`/pilots/${id}`)).tags.filter((t: any) => t.how === 'given').map((t: any) => t.id) as number[];
  await api.put(`/pilots/${p1.id}/tags`, { tagIds: [...await given(p1.id), tag.id] });
  const p2Tags = await given(p2.id);
  const settingsBefore = await api.get('/settings');
  const itemBefore = (await api.get<any[]>('/training')).find((i) => i.id === item.id);
  expect((await api.get(`/pilots/${p1.id}`)).sections.flatMap((s: any) => s.items).some((i: any) => i.itemId === item.id)).toBe(true);

  backupNow();
  const stamp = (await api.get<any[]>('/recover'))[0].stamp;

  // The mistakes.
  expect((await api.del(`/tags/${tag.id}?confirm=1`)).ok).toBe(true);
  await api.put(`/pilots/${p2.id}/tags`, { tagIds: [] });
  await api.put(`/training/${item.id}`, { ...itemBefore, sectionId: itemBefore.section_id, manualRef: itemBefore.manual_ref, months: 24, anyTags: [] });
  await api.patch('/settings', { renewalWindowDays: settingsBefore.renewalWindowDays + 7 });
  expect((await api.get(`/pilots/${p1.id}`)).sections.flatMap((s: any) => s.items).find((i: any) => i.itemId === item.id)?.assignment ?? 'archived').not.toBe('active');

  // What the backup shows.
  const { differences } = await api.get<{ differences: any[] }>(`/recover/${stamp}`);
  const find = (kind: string, id: unknown) => differences.find((d) => d.kind === kind && d.id === id);
  expect(find('tag', tag.id)).toMatchObject({ change: 'deleted', label: `Tag "${tagName}"` });
  expect(find('pilotTags', p2.id)).toMatchObject({ change: 'changed', now: 'none' });
  expect(find('training', item.id).before).toMatch(/12 months/);
  expect(find('setting', 'renewalWindowDays')).toMatchObject({ label: 'Early renewal keeps the date', before: `${settingsBefore.renewalWindowDays} days` });
  // The pilot who held the deleted tag shows too, but can only be put back once the tag is back.
  expect(find('pilotTags', p1.id).note).toMatch(/deleted/);

  // Put the tag back from the screen.
  await page.goto('/recover');
  await page.getByRole('combobox', { name: 'Backup' }).selectOption(stamp);
  const row = page.locator('tr', { hasText: `Tag "${tagName}"` });
  await expect(row).toContainText('Deleted since');
  await row.getByRole('button', { name: 'Bring back' }).click();
  await expect(page.getByText(`Tag "${tagName}" is back as it was in the backup.`)).toBeVisible();
  // Same id, the pilot holds it again, the training item uses it again (the item's months are still the mistake).
  const t = (await api.get<any[]>('/tags')).find((x) => x.id === tag.id);
  expect(t?.name).toBe(tagName);
  expect((await given(p1.id))).toContain(tag.id);

  // The rest through the same list.
  const after = (await api.get<{ differences: any[] }>(`/recover/${stamp}`)).differences;
  expect(after.find((d) => d.kind === 'tag' && d.id === tag.id)).toBeUndefined();
  expect(after.find((d) => d.kind === 'pilotTags' && d.id === p1.id)).toBeUndefined();
  for (const d of after.filter((x) => (x.kind === 'pilotTags' && x.id === p2.id) || (x.kind === 'training' && x.id === item.id) || (x.kind === 'setting' && x.id === 'renewalWindowDays'))) {
    const r = await api.call(d.revert.method, d.revert.url, d.revert.body);
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  }
  expect((await given(p2.id)).sort()).toEqual([...p2Tags].sort());
  const itemNow = (await api.get<any[]>('/training')).find((i) => i.id === item.id);
  expect(itemNow).toMatchObject({ months: 12, anyTags: [tag.id] });
  expect((await api.get('/settings')).renewalWindowDays).toBe(settingsBefore.renewalWindowDays);
  expect((await api.get(`/pilots/${p1.id}`)).sections.flatMap((s: any) => s.items).find((i: any) => i.itemId === item.id)?.assignment).toBe('active');
  // Everything changed since the backup was this test's mistakes, so nothing is left.
  expect((await api.get<{ differences: any[] }>(`/recover/${stamp}`)).differences).toEqual([]);

  // Logged.
  const log = await api.get<any[]>('/audit?limit=50&action=recover.');
  expect(log.some((e) => e.action === 'recover.tag_restored')).toBe(true);
  expect(errors).toEqual([]);
});
