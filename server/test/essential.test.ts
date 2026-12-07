// New setups start with only the CARs essential certificates ticked (server/src/lib/cars.ts); the admin can change it on
// the Training page. Items added by hand still start essential.
import { describe, it, expect } from 'vitest';
import { testApp } from './helpers/app.js';
import { seedDemo } from '../src/lib/demo.js';
import { carsEssential } from '../src/lib/cars.js';

describe('essential certificates on a new setup', () => {
  it('the demo seed marks only the CARs items essential', async () => {
    const t = await testApp();
    await seedDemo(t.db, t.ctx.key);
    const items = t.db.prepare('SELECT name, essential FROM training_items').all() as { name: string; essential: number }[];
    expect(items.length).toBeGreaterThan(100);
    for (const i of items) expect(!!i.essential, i.name).toBe(!!carsEssential(i.name));
    const n = items.filter((i) => i.essential).length;
    expect(n).toBeGreaterThan(20);
    expect(n).toBeLessThan(items.length);
    expect(items.find((i) => i.name === 'Pilot licence')!.essential).toBe(1);
  });
});
