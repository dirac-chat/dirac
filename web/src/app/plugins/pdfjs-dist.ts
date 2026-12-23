import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { trimTrailingSlash } from '../utils/common';

export type Pdf = PDFDocumentProxy;

/** The address of a file that lies beside the app (see `vite.config.js`). */
const beside = (path: string): string =>
  new URL(`${trimTrailingSlash(import.meta.env.BASE_URL)}/${path}`, window.location.href).href;

/** Reads a PDF. It rejects with a `PasswordException` where the file is locked. */
export const readPdf = async (file: Blob): Promise<Pdf> => {
  const [pdfjs, data] = await Promise.all([
    import('pdfjs-dist/legacy/build/pdf.mjs'),
    file.arrayBuffer(),
  ]);
  pdfjs.GlobalWorkerOptions.workerSrc = beside('pdf.worker.min.js');
  return pdfjs.getDocument({
    data,
    cMapUrl: beside('pdfjs/cmaps/'),
    iccUrl: beside('pdfjs/iccs/'),
    standardFontDataUrl: beside('pdfjs/standard_fonts/'),
    wasmUrl: beside('pdfjs/wasm/'),
  }).promise;
};

/** Whether a PDF could not be read because it asks for a password. */
export const isLockedPdf = (error: unknown): boolean =>
  error instanceof Error && error.name === 'PasswordException';

/** The most pixels a page is drawn with: some devices draw nothing larger. */
const MAX_PIXELS = 4096 * 4096;

/** How many pixels a page has for each of its own on the screen. */
export const pageSharpness = (width: number, height: number, screen: number): number =>
  Math.min(screen, Math.sqrt(MAX_PIXELS / (width * height)));

/**
 * Draws a page as sharp as the screen, `zoom` times its size, on a canvas of
 * its own. Aborting `signal` gives it up.
 */
export const drawPdfPage = async (
  pdf: Pdf,
  number: number,
  zoom: number,
  signal: AbortSignal
): Promise<HTMLCanvasElement> => {
  const page = await pdf.getPage(number);
  signal.throwIfAborted();
  const { width, height } = page.getViewport({ scale: zoom });
  const sharpness = pageSharpness(width, height, window.devicePixelRatio || 1);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(width * sharpness));
  canvas.height = Math.max(1, Math.floor(height * sharpness));
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  const drawing = page.render({
    canvas,
    viewport: page.getViewport({ scale: zoom * sharpness }),
  });
  const giveUp = () => drawing.cancel();
  signal.addEventListener('abort', giveUp);
  try {
    await drawing.promise;
  } finally {
    signal.removeEventListener('abort', giveUp);
  }
  return canvas;
};
