import { describe, it, expect } from 'vitest';
import { passwordProblems } from '../src/security/auth.js';
import { DEMO_PASSWORD } from '../src/lib/demo.js';
import { PW } from './helpers/app.js';

// IT security review (Dec 2026): the list of refused passwords was four words long.
describe('common passwords', () => {
  it('refuses passwords from the common list, also with digits and symbols added around a common word', () => {
    for (const pw of ['1qaz2wsx3edc', 'Sunshine2026!', '!!Welcome123', 'Football1234', 'iloveyou12345', 'Missinippi2026', 'P@ssw0rd-2026'])
      expect(passwordProblems(pw, 10), pw).not.toBeNull();
  });
  it('still accepts long passphrases and other ordinary strong passwords', () => {
    for (const pw of [PW, DEMO_PASSWORD, 'Lantern-orbit-maple-47', 'Staff passphrase 2026!', 'a long and unusual phrase 42'])
      expect(passwordProblems(pw, 10), pw).toBeNull();
  });
});
