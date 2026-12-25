import React, { memo, useMemo } from 'react';
import type { HTMLReactParserOptions } from 'html-react-parser';
import type { Opts as LinkifyOpts } from 'linkifyjs';
import { parseMessageHtml, scaleSystemEmoji } from '../../plugins/react-custom-html-parser';
import { getSanitizedCustomHtml } from '../../utils/sanitizedHtmlCache';
import { hasSpoiler } from '../../utils/spoilers';
import { NotificationText } from '../NotificationText';
import { Spoiler } from './Spoiler';

type RenderBodyProps = {
  body: string;
  customBody?: string;
  htmlReactParserOptions: HTMLReactParserOptions;
  linkifyOpts: LinkifyOpts;
  highlightRegex?: RegExp;
};

/** The words of a message: its formatted text, or where nothing of that can be shown its plain one. */
export const RenderBody = memo(
  ({ body, customBody, htmlReactParserOptions, linkifyOpts, highlightRegex }: RenderBodyProps) => {
    const formatted = useMemo(() => {
      const clean = customBody && getSanitizedCustomHtml(customBody);
      return clean ? parseMessageHtml(clean, htmlReactParserOptions) : undefined;
    }, [customBody, htmlReactParserOptions]);
    if (formatted !== undefined) return formatted;

    const plain = (
      <NotificationText
        text={body}
        render={scaleSystemEmoji}
        linkifyOpts={linkifyOpts}
        highlightRegex={highlightRegex}
      />
    );
    if (customBody === undefined) return plain;
    // Any of these words may be those that the sender covered.
    const shown = hasSpoiler(customBody) ? <Spoiler>{plain}</Spoiler> : plain;
    // Around formatted text the lines of the source are none of the message's.
    return <span style={{ whiteSpace: 'pre-wrap' }}>{shown}</span>;
  }
);
RenderBody.displayName = 'RenderBody';
