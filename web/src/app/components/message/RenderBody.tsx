import React, { ReactNode, useMemo } from 'react';
import parse, { HTMLReactParserOptions } from 'html-react-parser';
import { Opts } from 'linkifyjs';
import { clearSanitizedHtmlCache, getSanitizedCustomHtml } from '../../utils/sanitizedHtmlCache';
import { NotificationText } from '../NotificationText';
import { scaleSystemEmoji } from '../../plugins/react-custom-html-parser';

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
        highlightRegex={highlightRegex}
        render={scaleSystemEmoji}
      />
    );
  }, [body, customBody, highlightRegex, linkifyOpts]);

  if (customBody) {
    return customBodyJSX;
  }
  return plainBodyJSX;
}
