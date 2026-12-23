import React, { memo, useMemo } from 'react';
import type { HTMLReactParserOptions } from 'html-react-parser';
import type { Opts as LinkifyOpts } from 'linkifyjs';
import { parseMessageHtml, scaleSystemEmoji } from '../../plugins/react-custom-html-parser';
import { trimReplyFromFormattedBody } from '../../utils/room';
import { getSanitizedCustomHtml } from '../../utils/sanitizedHtmlCache';
import { NotificationText } from '../NotificationText';
import { MessageEmptyContent } from './content';

/** Whether cleaned HTML has anything to see: a word, a picture or a line. */
const showsSomething = (clean: string): boolean =>
  /<(?:img|hr)\b/.test(clean) || clean.replace(/<[^>]*>/g, '').trim() !== '';

type RenderBodyProps = {
  body: string;
  customBody?: string;
  htmlReactParserOptions: HTMLReactParserOptions;
  linkifyOpts: LinkifyOpts;
  highlightRegex?: RegExp;
};

/** The words of a message: its formatted text, or where that shows nothing its plain one. */
export const RenderBody = memo(
  ({ body, customBody, htmlReactParserOptions, linkifyOpts, highlightRegex }: RenderBodyProps) => {
    const formatted = useMemo(() => {
      const clean = customBody && getSanitizedCustomHtml(trimReplyFromFormattedBody(customBody));
      return clean && showsSomething(clean)
        ? parseMessageHtml(clean, htmlReactParserOptions)
        : undefined;
    }, [customBody, htmlReactParserOptions]);

    if (formatted !== undefined) return formatted;
    if (!body) return <MessageEmptyContent />;
    const plain = (
      <NotificationText
        text={body}
        render={scaleSystemEmoji}
        linkifyOpts={linkifyOpts}
        highlightRegex={highlightRegex}
      />
    );
    // Around formatted text the lines of the source are none of the message's.
    return customBody === undefined ? (
      plain
    ) : (
      <span style={{ whiteSpace: 'pre-wrap' }}>{plain}</span>
    );
  }
);
RenderBody.displayName = 'RenderBody';
