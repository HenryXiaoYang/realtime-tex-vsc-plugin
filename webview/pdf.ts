// pdf.js: pages the live renderer cannot draw exactly (TikZ, specials, unsupported fonts) and
// PDF images included with \includegraphics.
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PdfWord } from '../src/messages';
import { pdfContentBox } from './links';
import { pdfWords } from './pdfText';

let workerReady: Promise<void> | undefined;
let worker: pdfjs.PDFWorker | undefined;

/** pdf.js runs its parser in a worker; webviews cannot start workers from resource URLs, so
 * the worker module is fetched and started from a blob URL.
 *
 * Every document is opened with this one `PDFWorker` passed explicitly. With only
 * `GlobalWorkerOptions.workerPort` set, pdf.js gives each document the shared worker as its
 * own, and destroying any document (the previous layout's PDF, a rasterized PDF image) destroys
 * that worker: a document opened meanwhile fails with "PDFWorker.fromPort - the worker is being
 * destroyed" or "Worker was destroyed", and degraded pages stay drawn from their display list
 * until the next layout brings a PDF. A worker passed in `getDocument({ worker })` is never
 * destroyed with a document. */
export function initPdfWorker(workerUrl: string): Promise<void> {
  workerReady ??= (async () => {
    const code = await (await fetch(workerUrl)).text();
    const blob = new Blob([code], { type: 'text/javascript' });
    worker = pdfjs.PDFWorker.fromPort({ port: new Worker(URL.createObjectURL(blob), { type: 'module' }) }) as pdfjs.PDFWorker;
  })();
  return workerReady;
}

export type PdfDoc = pdfjs.PDFDocumentProxy;

export async function openPdf(data: Uint8Array): Promise<PdfDoc> {
  await workerReady;
  // pdf.js transfers the buffer to the worker: hand it a copy
  return pdfjs.getDocument({ data: data.slice(), worker, isEvalSupported: false, disableFontFace: false }).promise;
}

/** Render page `n` (1-based) into `ctx`, scaled to `width`×`height` device pixels. The rotated
 * and cropped PDF viewport is fit into the page canvas and anchored top-left; the link overlay
 * uses the same `pdfContentBox` mapping, so hotspots stay on the painted content. */
export async function renderPdfPage(doc: PdfDoc, n: number, ctx: CanvasRenderingContext2D, width: number, height: number): Promise<void> {
  const page = await doc.getPage(n);
  const vp1 = page.getViewport({ scale: 1 });
  const box = pdfContentBox(width, height, vp1.width / vp1.height);
  const scale = box ? box.w / vp1.width : Math.min(width / vp1.width, height / vp1.height);
  const viewport = page.getViewport({ scale });
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  await page.render({ canvasContext: ctx, viewport }).promise;
}

/** The text of page `n` placed as `renderPdfPage` draws it on a `widthSp`×`heightSp` page, in sp. */
export async function pdfPageWords(doc: PdfDoc, n: number, widthSp: number, heightSp: number): Promise<PdfWord[]> {
  const page = await doc.getPage(n);
  const vp1 = page.getViewport({ scale: 1 });
  const box = pdfContentBox(widthSp, heightSp, vp1.width / vp1.height);
  const scale = box ? box.w / vp1.width : Math.min(widthSp / vp1.width, heightSp / vp1.height);
  return pdfWords((await page.getTextContent()).items, page.getViewport({ scale }).transform, scale);
}

/** Rasterize a PDF image (page `n`) for drawing with drawImage. */
export async function rasterizePdfImage(data: Uint8Array, n: number): Promise<CanvasImageSource> {
  const doc = await openPdf(data);
  const page = await doc.getPage(Math.max(1, Math.min(n, doc.numPages)));
  const vp1 = page.getViewport({ scale: 1 });
  // enough pixels for a sharp figure at 200 % zoom on a 2× screen
  const scale = Math.min(6, 2400 / Math.max(vp1.width, vp1.height));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  await page.render({ canvasContext: canvas.getContext('2d')!, viewport }).promise;
  void doc.destroy();
  return canvas;
}
