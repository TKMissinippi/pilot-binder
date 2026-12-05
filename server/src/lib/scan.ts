// Upload screening, run on every file before it is accepted.
//
// 1. pdfActiveContent(): PDFs may carry scripts, "launch a program" actions, embedded files and Flash/XFA
//    content. A scanned medical or a certificate never needs any of that, so such a PDF is refused with a
//    plain message (print it to PDF or scan it again). The check reads the raw bytes and also inflates every
//    compressed stream, because PDF 1.5+ hides most dictionaries inside compressed object streams.
// 2. virusScan(): optional, off unless PB_AV_SCAN is set. "defender" runs Microsoft Defender's command-line
//    scanner (MpCmdRun.exe) on the file; "command" runs any scanner given in PB_AV_COMMAND. The plain file
//    exists on disk only for the scan, in <dataDir>/scan, and is deleted straight after. If the scanner cannot
//    run, the upload is refused (fail closed) and admins see it in the security alerts.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

export class ScanError extends Error { statusCode = 400; }

// Names that make a PDF do something rather than show something.
// The two-letter name "JS" (the script inside a JavaScript action) is deliberately not listed: a script action
// always carries "/S /JavaScript" in the same dictionary, which is caught, while "/JS" on its own turns up by
// chance in the picture data of ordinary scans (about 1 in 200 per megabyte), which were then refused.
const ACTIVE = new Set(['JavaScript', 'Launch', 'EmbeddedFile', 'EmbeddedFiles', 'RichMedia', 'XFA', 'SubmitForm', 'ImportData', 'GoToE']);
const MAX_INFLATED = 200 * 1024 * 1024;   // stop a "zip bomb" stream from exhausting memory

/** PDF names, with #xx escapes decoded (so "/J#61vaScript" is still seen as JavaScript). */
function namesIn(buf: Buffer, found: Set<string>) {
  const s = buf.toString('latin1');
  const re = /\/([A-Za-z0-9#]{2,20})(?=[\s/<>\[\]()%{}]|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const n = m[1].includes('#') ? m[1].replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) : m[1];
    if (ACTIVE.has(n)) found.add(n);
  }
}

/** The active features found in a PDF, empty if none. */
export function pdfActiveContent(pdf: Buffer): string[] {
  const found = new Set<string>();
  namesIn(pdf, found);
  let inflated = 0;
  let at = 0;
  for (;;) {
    const start = pdf.indexOf('stream', at, 'latin1');
    if (start < 0) break;
    let body = start + 6;
    if (pdf[body] === 0x0d) body++;
    if (pdf[body] === 0x0a) body++;
    const end = pdf.indexOf('endstream', body, 'latin1');
    if (end < 0) break;
    at = end + 9;
    if (pdf.subarray(start - 3, start).toString('latin1') === 'end') continue;
    // Picture data is never read as PDF objects, so image streams are not inflated: a large scan in Flate
    // compression no longer counts towards the limit below. (An object stream claiming to be an image is still read.)
    const dict = pdf.subarray(Math.max(0, start - 2048), start).toString('latin1');
    const heads = [...dict.matchAll(/\d+\s+\d+\s+obj\b/g)];
    const own = heads.length ? dict.slice(heads[heads.length - 1].index!) : '';   // this stream's own dictionary only
    if (/\/Subtype\s*\/Image\b/.test(own) && !/\/Type\s*\/(ObjStm|XRef)\b/.test(own)) continue;
    try {
      const out = zlib.inflateSync(pdf.subarray(body, end), { maxOutputLength: Math.max(1, MAX_INFLATED - inflated) });
      inflated += out.length;
      namesIn(out, found);
    } catch { /* not Flate, or damaged: images and other encodings are fine to skip */ }
    if (inflated >= MAX_INFLATED) { found.add('oversized compressed content'); break; }
  }
  return [...found].sort();
}

export interface ScanConfig { mode: 'off' | 'defender' | 'command'; command?: string; workDir: string; timeoutMs?: number }

const DEFENDER = process.env.PB_DEFENDER_PATH ?? 'C:\\Program Files\\Windows Defender\\MpCmdRun.exe';

/** Splits a command line into the program and its arguments, honouring "double quotes". */
function splitCommand(cmd: string): string[] {
  return (cmd.match(/"[^"]*"|\S+/g) ?? []).map((p) => p.replace(/^"|"$/g, ''));
}

function run(file: string, args: string[], timeoutMs: number): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as any).code === 'number' ? (err as any).code : null) : 0;
      resolve({ code, out: `${stdout ?? ''}${stderr ?? ''}`.slice(-2000) });
    });
  });
}

export type ScanResult = { clean: true; engine: string } | { clean: false; engine: string; threat?: string };

export function makeScanner(cfg: ScanConfig) {
  if (cfg.mode !== 'off') fs.mkdirSync(cfg.workDir, { recursive: true });
  return {
    mode: cfg.mode,
    /** Throws ScanError (refuse the upload) or a plain Error (scanner broken: refuse and alert). */
    async scan(data: Buffer): Promise<ScanResult> {
      if (cfg.mode === 'off') return { clean: true, engine: 'off' };
      const file = path.join(cfg.workDir, `${crypto.randomBytes(12).toString('hex')}.bin`);
      fs.writeFileSync(file, data, { mode: 0o600 });
      try {
        // Real-time protection may already have removed it the moment it was written.
        if (!fs.existsSync(file)) return { clean: false, engine: cfg.mode, threat: 'removed on write by real-time protection' };
        if (cfg.mode === 'defender') {
          // Exit codes: 0 no threat, 2 threat found. -DisableRemediation leaves the file for us to delete.
          const r = await run(DEFENDER, ['-Scan', '-ScanType', '3', '-File', file, '-DisableRemediation'], cfg.timeoutMs ?? 120_000);
          if (r.code === 0) return { clean: true, engine: 'defender' };
          if (r.code === 2) return { clean: false, engine: 'defender', threat: /Threat\s*:\s*(.+)/i.exec(r.out)?.[1]?.trim() };
          throw new Error(`Microsoft Defender scan did not run (exit ${r.code}): ${r.out.trim().slice(0, 300)}`);
        }
        // Generic scanner (ClamAV convention): 0 clean, 1 infected, anything else is an error.
        const [prog, ...args] = splitCommand(cfg.command!);
        const r = await run(prog, args.map((a) => a.replace('{file}', file)), cfg.timeoutMs ?? 120_000);
        if (r.code === 0) return { clean: true, engine: path.basename(prog) };
        if (r.code === 1) return { clean: false, engine: path.basename(prog), threat: r.out.trim().split('\n')[0]?.slice(0, 200) };
        throw new Error(`Virus scanner did not run (exit ${r.code}): ${r.out.trim().slice(0, 300)}`);
      } finally {
        fs.rmSync(file, { force: true });
      }
    },
  };
}
export type Scanner = ReturnType<typeof makeScanner>;
