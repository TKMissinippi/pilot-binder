// Prints the separator sheets the test scans in this folder are made from (sheets.pdf: pilot, section and break sheet
// for made-up pilot 7, section 3), with the code that prints them for real. Then run make.py.
//   npx tsx test/fixtures/scanners/make-sheets.ts   (from server/)
// sheets-old.pdf is the same sheets as printed before December 2026 (one design for all three): kept so sheets
// already printed on paper are still tested.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { drawSheets } from '../../../src/lib/backscan.js';

const here = path.dirname(fileURLToPath(import.meta.url));
fs.writeFileSync(path.join(here, 'sheets.pdf'), await drawSheets([
  { kind: 'pilot', sep: { kind: 'pilot', pilotId: 7 }, pilot: 'Morgan Testpilot' },
  { kind: 'section', sep: { kind: 'section', pilotId: 7, sectionId: 3 }, pilot: 'Morgan Testpilot', num: '03', name: 'Aeromedical' },
  { kind: 'break', sep: { kind: 'break' } },
]));
