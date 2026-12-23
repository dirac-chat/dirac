import { htmlToDOM } from 'html-react-parser';
import { ChildNode, Element, isTag, isText } from 'domhandler';
import { URL_REG } from './regex';
import { getSanitizedCustomHtml } from './sanitizedHtmlCache';
import { hasSpoiler, outsideSpoilers } from './spoilers';

/** Cheap pre-check so messages without spoilers never hit the parser. */
const SPOILER_ATTR = 'data-mx-spoiler';

type Chunk = { kind: 'href' | 'text'; value: string };

const collectChunks = (node: ChildNode, out: Chunk[]) => {
  // Duck-typed (`type` field) rather than `instanceof`: html-dom-parser
  // bundles its own domhandler, so its nodes are not instances of ours.
  if (isText(node)) {
    out.push({ kind: 'text', value: node.data });
    return;
  }
  if (isTag(node)) {
    if (node.name === 'a' && typeof node.attribs.href === 'string') {
      out.push({ kind: 'href', value: node.attribs.href });
    }
    node.children.forEach((child) => collectChunks(child, out));
  }
};

const walk = (
  node: ChildNode,
  onSpoiler: (span: Element, reason: string | undefined) => void
) => {
  if (!isTag(node)) return;
  if (node.name === 'span' && SPOILER_ATTR in node.attribs) {
    const reason = node.attribs[SPOILER_ATTR];
    onSpoiler(node, reason || undefined);
    // Nested spoilers inside a spoiler add nothing.
    return;
  }
  node.children.forEach((child) => walk(child, onSpoiler));
};

/**
 * The addresses in the plain text of a message, each once. The signs that
 * Dirac and others write around a spoiler there are no part of one.
 */
export const addressesOf = (body: string, formattedBody: unknown): string[] => {
  const found = body.match(URL_REG) ?? [];
  const marked = hasSpoiler(formattedBody);
  return [...new Set(marked ? found.map((url) => url.split('||')[0]) : found)];
};

/**
 * URLs that sit inside `data-mx-spoiler` spans of a formatted body, mapped to
 * the spoiler's reason (undefined when the poster gave none).
 *
 * The plain `body` carries no spoiler markup, so URL previews extracted from
 * it would otherwise show a card for a link whose text is censored. Only
 * `formatted_body` knows which links are spoilered. Both the anchor hrefs and
 * any bare URLs in the span's text are collected, so a link survives whether
 * the sending client linkified it or not.
 *
 * Of the addresses `inBody`, those the message does not show outside of its
 * spoilers are in one as well, however it writes them.
 */
export const getSpoileredUrls = (
  formattedBody: string | undefined,
  inBody: string[] = []
): Map<string, string | undefined> => {
  const result = new Map<string, string | undefined>();
  // Attribute names are case-insensitive in HTML (the parser lowercases them).
  if (typeof formattedBody !== 'string' || !formattedBody.toLowerCase().includes(SPOILER_ATTR)) {
    return result;
  }

  let nodes: ChildNode[];
  // As the message is shown: cleaned, which also closes what was left open.
  const clean = getSanitizedCustomHtml(formattedBody);
  try {
    nodes = htmlToDOM(clean);
  } catch {
    return result;
  }

  nodes.forEach((node) =>
    walk(node, (span, reason) => {
      const chunks: Chunk[] = [];
      collectChunks(span, chunks);
      chunks.forEach((chunk) => {
        // An href is a whole URL on its own; the regex pass may miss it when
        // it has no scheme or an unusual shape, so it goes in verbatim as
        // well as through the same scan the plain body gets.
        const candidates: string[] = [...(chunk.value.match(URL_REG) ?? [])];
        if (chunk.kind === 'href') candidates.unshift(chunk.value);
        candidates.forEach((candidate) => {
          if (candidate.length === 0) return;
          if (!result.has(candidate)) result.set(candidate, reason);
        });
      });
    })
  );
  const readable = outsideSpoilers(clean);
  inBody.forEach((url) => {
    if (result.has(url) || readable.includes(url)) return;
    const similar = Array.from(result.keys()).find((known) => url.startsWith(known));
    result.set(url, similar && result.get(similar));
  });
  return result;
};
