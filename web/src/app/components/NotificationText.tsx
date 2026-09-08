import React, { createContext, ReactNode, useContext, useMemo } from 'react';
import { Text as DomText } from 'domhandler';
import { Options, Opts, tokenize } from 'linkifyjs';
import { useMatrixClient } from '../hooks/useMatrixClient';
import { useNotificationSettings } from '../hooks/useNotificationSettings';
import { getMxIdLocalPart } from '../utils/matrix';
import {
  HighlightTerm,
  htmlTextHighlightRanges,
  notificationHighlightTerms,
  textHighlightRanges,
} from '../notifications/textHighlights';
import * as css from '../styles/CustomHtml.css';

const HighlightContext = createContext<HighlightTerm[]>([]);

export function NotificationTextProvider({
  roomId,
  senderId,
  children,
}: {
  roomId: string;
  senderId?: string;
  children: ReactNode;
}) {
  const mx = useMatrixClient();
  const settings = useNotificationSettings();
  const userId = mx.getUserId();
  const displayName = userId ? mx.getUser(userId)?.displayName : undefined;
  const terms = useMemo(
    () =>
      !userId || senderId === userId
        ? []
        : notificationHighlightTerms(
            settings,
            roomId,
            displayName,
            getMxIdLocalPart(userId) ?? undefined
          ),
    [settings, roomId, userId, senderId, displayName]
  );
  return <HighlightContext.Provider value={terms}>{children}</HighlightContext.Provider>;
}

export function NotificationText({
  text,
  node,
  render,
  linkifyOpts,
}: {
  text: string;
  node?: DomText;
  render: (text: string) => ReactNode;
  linkifyOpts?: Opts;
}) {
  const terms = useContext(HighlightContext);
  const ranges = node ? htmlTextHighlightRanges(node, terms) : textHighlightRanges(text, terms);
  const renderRange = (start: number, end: number): ReactNode => {
    const children: ReactNode[] = [];
    let offset = start;
    ranges
      .filter((range) => range.end > start && range.start < end)
      .forEach((range) => {
        const left = Math.max(start, range.start);
        const right = Math.min(end, range.end);
        children.push(
          <React.Fragment key={`text-${offset}`}>{render(text.slice(offset, left))}</React.Fragment>
        );
        children.push(
          <mark key={`match-${left}`} className={css.NotificationTextMatch}>
            {render(text.slice(left, right))}
          </mark>
        );
        offset = right;
      });
    children.push(
      <React.Fragment key={`text-${offset}`}>{render(text.slice(offset, end))}</React.Fragment>
    );
    return React.createElement(React.Fragment, null, ...children);
  };
  if (!linkifyOpts) return <>{renderRange(0, text.length)}</>;
  // Tokenize before adding marks so a keyword inside a URL never splits its href.
  const options = new Options(linkifyOpts, ({ tagName, attributes, content }) =>
    React.createElement(tagName, attributes, content)
  );
  let offset = 0;
  const children = tokenize(text).map((token) => {
    const start = offset;
    offset += token.toString().length;
    if (!token.isLink || !options.check(token))
      return <React.Fragment key={start}>{renderRange(start, offset)}</React.Fragment>;
    const link = options.render(token);
    if (React.isValidElement<{ children?: ReactNode; 'data-mention-id'?: string }>(link)) {
      return React.cloneElement(
        link,
        { key: start },
        link.props['data-mention-id'] || link.props.children !== token.toString()
          ? link.props.children
          : renderRange(start, offset)
      );
    }
    return <React.Fragment key={start}>{renderRange(start, offset)}</React.Fragment>;
  });
  return React.createElement(React.Fragment, null, ...children);
}
