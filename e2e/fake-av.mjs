// Stand-in virus scanner for the end-to-end tests (PB_AV_SCAN=command). Exit 1 = infected when the file holds
// the EICAR test string, 0 = clean. Production uses Microsoft Defender or the company's scanner.
import fs from 'node:fs';
const data = fs.readFileSync(process.argv[2], 'latin1');
if (data.includes('EICAR-STANDARD-ANTIVIRUS-TEST-FILE')) { console.log('Found: EICAR test file'); process.exit(1); }
process.exit(0);
