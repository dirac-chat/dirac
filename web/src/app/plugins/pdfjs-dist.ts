import { useCallback, useEffect, useRef } from 'react';
import type * as PdfJsDist from 'pdfjs-dist';
import type { GetViewportParameters } from 'pdfjs-dist/types/src/display/api';
import { useAsyncCallback } from '../hooks/useAsyncCallback';
import { trimTrailingSlash } from '../utils/common';

export const usePdfJSLoader = () =>
  useAsyncCallback(
    useCallback(async () => {
      // The legacy build keeps working in browsers that lack the newest
      // JavaScript built-ins, which the modern build calls unguarded.
      const pdf = await import('pdfjs-dist/legacy/build/pdf.mjs');
      pdf.GlobalWorkerOptions.workerSrc = `${trimTrailingSlash(
        import.meta.env.BASE_URL
      )}/pdf.worker.min.js`;
      return pdf;
    }, [])
  );

export const usePdfDocumentLoader = (pdfJS: typeof PdfJsDist | undefined, src: string) => {
  const loadingTaskRef = useRef<PdfJsDist.PDFDocumentLoadingTask | undefined>(undefined);

  useEffect(
    () => () => {
      loadingTaskRef.current?.destroy().catch(() => undefined);
      loadingTaskRef.current = undefined;
    },
    []
  );

  return useAsyncCallback(
    useCallback(async () => {
      if (!pdfJS) {
        throw new Error('PdfJS is not loaded');
      }
      loadingTaskRef.current?.destroy().catch(() => undefined);
      // The worker fetches these on demand from the app's own origin. Absolute
      // URLs, because the worker would resolve relative ones against its own.
      const assets = new URL(
        `${trimTrailingSlash(import.meta.env.BASE_URL)}/pdfjs/`,
        window.location.href
      ).href;
      const loadingTask = pdfJS.getDocument({
        url: src,
        wasmUrl: `${assets}wasm/`,
        iccUrl: `${assets}iccs/`,
        cMapUrl: `${assets}cmaps/`,
        cMapPacked: true,
        standardFontDataUrl: `${assets}standard_fonts/`,
      });
      loadingTaskRef.current = loadingTask;
      return loadingTask.promise;
    }, [pdfJS, src])
  );
};

/** Zeroes a detached PDF canvas so its backing pixel store is freed immediately. */
export const releasePdfCanvas = (canvas: HTMLCanvasElement | null | undefined): void => {
  if (!canvas) return;
  // eslint-disable-next-line no-param-reassign
  canvas.width = 0;
  // eslint-disable-next-line no-param-reassign
  canvas.height = 0;
};

export type PdfPageRender = {
  promise: Promise<HTMLCanvasElement>;
  cancel: () => void;
};

/** What every browser still draws on: a larger canvas stays empty in some. */
const MAX_CANVAS_PIXELS = 16_777_216;
const MAX_CANVAS_SIDE = 16_384;

/**
 * The pixels drawn for each one of the page: as many as the screen has, and
 * fewer for a page whose canvas would grow too large.
 */
export const canvasDensity = (
  width: number,
  height: number,
  screen: number = window.devicePixelRatio
): number =>
  Math.min(
    screen || 1,
    Math.sqrt(MAX_CANVAS_PIXELS / (width * height)),
    MAX_CANVAS_SIDE / Math.max(width, height)
  );

/**
 * Renders one PDF page onto a fresh canvas, cleaning up PDF.js page resources
 * once rendering finishes or is cancelled.
 */
export const renderPdfPage = (
  doc: PdfJsDist.PDFDocumentProxy,
  pNo: number,
  opts: GetViewportParameters
): PdfPageRender => {
  let cancelled = false;
  let renderTask: PdfJsDist.RenderTask | undefined;
  let page: PdfJsDist.PDFPageProxy | undefined;
  let canvas: HTMLCanvasElement | undefined;

  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    renderTask?.cancel();
    page?.cleanup();
    releasePdfCanvas(canvas);
  };

  const promise = (async () => {
    const loadedPage = await doc.getPage(pNo);
    page = loadedPage;
    if (cancelled) {
      loadedPage.cleanup();
      throw new Error('PDF render cancelled');
    }
    const pageViewport = loadedPage.getViewport(opts);
    const nextCanvas = document.createElement('canvas');
    canvas = nextCanvas;
    const context = nextCanvas.getContext('2d');

    if (!context) {
      loadedPage.cleanup();
      releasePdfCanvas(nextCanvas);
      throw new Error('failed to render page.');
    }

    const density = canvasDensity(pageViewport.width, pageViewport.height);
    nextCanvas.width = Math.max(1, Math.floor(pageViewport.width * density));
    nextCanvas.height = Math.max(1, Math.floor(pageViewport.height * density));
    nextCanvas.style.width = `${pageViewport.width}px`;
    nextCanvas.style.height = `${pageViewport.height}px`;

    const task = loadedPage.render({
      canvas: nextCanvas,
      canvasContext: context,
      viewport: pageViewport,
      transform: density === 1 ? undefined : [density, 0, 0, density, 0, 0],
    });
    renderTask = task;

    try {
      await task.promise;
    } catch (error) {
      releasePdfCanvas(nextCanvas);
      throw error;
    } finally {
      loadedPage.cleanup();
    }

    if (cancelled) {
      releasePdfCanvas(nextCanvas);
      throw new Error('PDF render cancelled');
    }

    return nextCanvas;
  })();

  return { promise, cancel };
};

export const createPage = async (
  doc: PdfJsDist.PDFDocumentProxy,
  pNo: number,
  opts: GetViewportParameters
): Promise<HTMLCanvasElement> => renderPdfPage(doc, pNo, opts).promise;
