/**
 * What an image element gets of a media answer. A browser reads an SVG or
 * another XML document in an image element only when the answer names that
 * type, and tells a picture made of pixels by its bytes. Dirac shows received
 * pictures made of pixels only, so an answer that names a document is handed
 * over as plain bytes: a picture sent under the wrong type still shows.
 */

const DOCUMENT_TYPE = /\b(?:svg|xml|html)\b/i;

/** `response` as an answer to a request for `destination`. */
export const passivePicture = (response: Response, destination: string): Response => {
  if (destination !== 'image') return response;
  if (!DOCUMENT_TYPE.test(response.headers.get('Content-Type') ?? '')) return response;
  const headers = new Headers(response.headers);
  headers.set('Content-Type', 'application/octet-stream');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};
