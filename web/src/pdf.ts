// pdf.js, shared by the flip-through view and the form editor. Loaded the first time it is needed (it is large),
// with its worker and run-time files (WebAssembly decoders, fonts, character maps) served from this site.
import type { PDFDocumentProxy } from 'pdfjs-dist';

let pdfjsP: Promise<typeof import('pdfjs-dist')> | null = null;
export function pdfjs() {
  return (pdfjsP ??= Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]).then(([lib, worker]) => {
    lib.GlobalWorkerOptions.workerSrc = worker.default;
    return lib;
  }));
}

/** Fetches a PDF from the API (with the session cookie) and opens it; or opens one already in hand (a form saved
 *  on the iPad for use with no signal), as a copy, since pdf.js takes the bytes it is given. */
export async function openPdf(src: string | ArrayBuffer): Promise<PDFDocumentProxy> {
  let data: Uint8Array;
  if (typeof src === 'string') {
    const res = await fetch(src, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(res.status === 403 ? 'You may not open this document.' : `The document could not be fetched (${res.status}).`);
    data = new Uint8Array(await res.arrayBuffer());
  } else data = new Uint8Array(src.slice(0));
  const lib = await pdfjs();
  return lib.getDocument({ data, wasmUrl: '/pdfjs/wasm/', standardFontDataUrl: '/pdfjs/standard_fonts/', cMapUrl: '/pdfjs/cmaps/', iccUrl: '/pdfjs/iccs/', isEvalSupported: false, enableScripting: false } as any).promise;
}
