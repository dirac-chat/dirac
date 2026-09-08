import React, { ReactNode, useMemo } from 'react';
import parse, { HTMLReactParserOptions } from 'html-react-parser';
import { Opts } from 'linkifyjs';
import { sanitizeCustomHtml } from '../../utils/sanitize';
import { NotificationText } from '../NotificationText';
import { highlightText, scaleSystemEmoji } from '../../plugins/react-custom-html-parser';

// sanitize-html is the most expensive step of rendering a formatted body and
// is a pure function of its input, so the output is shared across mounts of
// the same content: rows scrolled out of the virtual window and back in, a
// local echo remounting under its real event id, the same message quoted in
// several places. Bounded, least-recently-used eviction; Map iteration order
// is insertion order, so re-inserting on a hit keeps recent entries last.
const SANITIZED_HTML_CACHE_LIMIT = 500;
// Bodies above this are not cached so a handful of huge messages cannot pin
// megabytes of HTML in memory.
const SANITIZED_HTML_CACHE_MAX_LENGTH = 100_000;
const sanitizedHtmlCache = new Map<string, string>();

export const getSanitizedCustomHtml = (customHtml: string): string => {
  const cached = sanitizedHtmlCache.get(customHtml);
  if (cached !== undefined) {
    sanitizedHtmlCache.delete(customHtml);
    sanitizedHtmlCache.set(customHtml, cached);
    return cached;
  }
  const sanitized = sanitizeCustomHtml(customHtml);
  if (customHtml.length <= SANITIZED_HTML_CACHE_MAX_LENGTH) {
    sanitizedHtmlCache.set(customHtml, sanitized);
    if (sanitizedHtmlCache.size > SANITIZED_HTML_CACHE_LIMIT) {
      const oldest = sanitizedHtmlCache.keys().next().value;
      if (oldest !== undefined) sanitizedHtmlCache.delete(oldest);
    }
  }
  return sanitized;
};

type RenderBodyProps = {
  body: string;
  customBody?: string;

  highlightRegex?: RegExp;
  htmlReactParserOptions: HTMLReactParserOptions;
  linkifyOpts: Opts;
};
export function RenderBody({
  body,
  customBody,
  highlightRegex,
  htmlReactParserOptions,
  linkifyOpts,
}: RenderBodyProps) {
  // The parsed trees are memoized on their actual inputs so a re-render of the
  // message (new receipt, echo status, reaction, unrelated timeline change)
  // returns the very same React elements, which lets React skip reconciling
  // the whole body subtree. Anything that changes what is rendered — an edit
  // (new body), a different parser or linkify configuration (new handlers,
  // client, room), a new highlight — is a dependency and rebuilds the tree.
  const customBodyJSX = useMemo<ReactNode>(
    () =>
      customBody ? parse(getSanitizedCustomHtml(customBody), htmlReactParserOptions) : undefined,
    [customBody, htmlReactParserOptions]
  );
  const plainBodyJSX = useMemo<ReactNode>(() => {
    if (customBody) return undefined;
    return (
      <NotificationText
        text={body}
        linkifyOpts={linkifyOpts}
        render={(text) =>
          highlightRegex
            ? highlightText(highlightRegex, scaleSystemEmoji(text))
            : scaleSystemEmoji(text)
        }
      />
    );
  }, [body, customBody, highlightRegex, linkifyOpts]);

  if (customBody) {
    return customBodyJSX;
  }
  return plainBodyJSX;
}
