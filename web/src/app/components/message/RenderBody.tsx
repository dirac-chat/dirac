import React, { ReactNode, useMemo } from 'react';
import { HTMLReactParserOptions } from 'html-react-parser';
import { Opts } from 'linkifyjs';
import { clearSanitizedHtmlCache, getSanitizedCustomHtml } from '../../utils/sanitizedHtmlCache';
import { NotificationText } from '../NotificationText';
import { parseMessageHtml, scaleSystemEmoji } from '../../plugins/react-custom-html-parser';
import { hasSpoiler } from '../../utils/spoilers';
import { Spoiler } from './Spoiler';

export { clearSanitizedHtmlCache, getSanitizedCustomHtml };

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
  // Nothing is left of it when it cannot be shown: the plain text is, then.
  const cleanBody = useMemo(
    () => (customBody ? getSanitizedCustomHtml(customBody) : ''),
    [customBody]
  );
  const customBodyJSX = useMemo<ReactNode>(
    () => (cleanBody ? parseMessageHtml(cleanBody, htmlReactParserOptions) : undefined),
    [cleanBody, htmlReactParserOptions]
  );
  const plainBodyJSX = useMemo<ReactNode>(() => {
    if (cleanBody) return undefined;
    return (
      <NotificationText
        text={body}
        linkifyOpts={linkifyOpts}
        highlightRegex={highlightRegex}
        render={scaleSystemEmoji}
      />
    );
  }, [body, cleanBody, highlightRegex, linkifyOpts]);

  if (cleanBody) {
    return customBodyJSX;
  }
  // What is around it was made for HTML, which joins lines.
  if (customBody !== undefined) {
    return (
      <span style={{ whiteSpace: 'pre-wrap' }}>
        {/* Which part of it is the spoiler cannot be told. */}
        {hasSpoiler(customBody) ? <Spoiler>{plainBodyJSX}</Spoiler> : plainBodyJSX}
      </span>
    );
  }
  return plainBodyJSX;
}
