import { describe, expect, it } from 'vitest';
import { stepsFor, tourRole } from '../../web/src/tour/steps';

describe('the tour for each role', () => {
  it('pilots, training captains, the chief pilot and admins have one; auditors do not', () => {
    expect(['pilot', 'training_captain', 'chief_pilot', 'admin', 'auditor'].map(tourRole)).toEqual(['pilot', 'training_captain', 'chief_pilot', 'admin', null]);
  });
  it('the pilot tour is about the phone app: status, scanning, reading, reminders, my info', () => {
    expect(stepsFor('pilot').map((s) => s.title)).toEqual(['Welcome to PTR', 'Your status', 'Scan and send', 'After you send', 'Something to read', 'Reminders', 'My info']);
  });
  it('each office role gets one Dashboard step, worded for them', () => {
    for (const r of ['training_captain', 'chief_pilot', 'admin'] as const) expect(stepsFor(r).filter((s) => s.title === 'Dashboard')).toHaveLength(1);
    expect(stepsFor('training_captain').find((s) => s.title === 'Dashboard')!.text).toContain('your aircraft');
    expect(stepsFor('admin').find((s) => s.title === 'Dashboard')!.text).not.toContain('your aircraft');
  });
  it('every tour starts with a welcome, is short, and every step is plain words', () => {
    for (const r of ['pilot', 'training_captain', 'chief_pilot', 'admin'] as const) {
      const steps = stepsFor(r);
      expect(steps[0].target).toBeUndefined();
      expect(steps.length).toBeLessThanOrEqual(13);
      for (const s of steps) expect(s.text.length).toBeLessThan(260);
    }
  });
});
