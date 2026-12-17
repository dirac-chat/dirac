import React, { createContext, ReactNode, useContext, useMemo } from 'react';
import { Text as DomText } from 'domhandler';
import { Options, Opts, tokenize } from 'linkifyjs';
import { useAccount, useStreamItem } from '../../backend/hooks';
import { useMember } from '../hooks/useMembers';
import { useNotificationSettings } from '../hooks/useNotificationSettings';
import { useBlockedMentionsSet } from '../hooks/useBlockedMentions';
import { getMxIdLocalPart } from '../utils/matrix';
import {
  HighlightTerm,
  htmlTextHighlightRanges,
  notificationHighlightTerms,
  textHighlightRanges,
  searchTextRanges,
  htmlSearchTextRanges,
} from '../notifications/textHighlights';
import * as css from '../styles/CustomHtml.css';

const HighlightContext = createContext<HighlightTerm[]>([]);
const MentionHighlightSuppressedContext = createContext<boolean>(false);

/** Whether inline mention pills inside this message should not highlight. */
export const useMentionHighlightSuppressed = (): boolean =>
  useContext(MentionHighlightSuppressedContext);

/**
 * Marks whether mention pills rendered inside `children` come from a sender
 * whose mentions are blocked, without enabling keyword/name text marks.
 */
export function MentionSenderProvider({
  senderId,
  children,
}: {
  senderId?: string;
  children: ReactNode;
}) {
  const blockedMentions = useBlockedMentionsSet();
  const suppressed = Boolean(senderId && blockedMentions.has(senderId));
  return (
    <MentionHighlightSuppressedContext.Provider value={suppressed}>
      {children}
    </MentionHighlightSuppressedContext.Provider>
  );
}

export function NotificationTextProvider({
  roomId,
  senderId,
  children,
}: {
  roomId: string;
  senderId?: string;
  children: ReactNode;
}) {
  const settings = useNotificationSettings();
  const blockedMentions = useBlockedMentionsSet();
  const blocked = Boolean(senderId && blockedMentions.has(senderId));
  const account = useAccount();
  const summary = useStreamItem('accounts', {}, undefined, account);
  const userId = summary?.userId;
  // The name the room knows the user by, else the account's own: as the
  // notifications match it, without a suffix that tells equal names apart.
  const member = useMember(roomId, userId ?? account);
  const roomName = member?.displayName?.trim() ? member.displayName : undefined;
  const displayName = (roomName !== userId && roomName) || summary?.displayName;
  const terms = useMemo(
    () =>
      !userId || senderId === userId || blocked
        ? []
        : notificationHighlightTerms(
            settings,
            roomId,
            displayName,
            getMxIdLocalPart(userId) ?? undefined
          ),
    [settings, roomId, userId, senderId, displayName, blocked]
  );
  return (
    <MentionHighlightSuppressedContext.Provider value={blocked}>
      <HighlightContext.Provider value={terms}>{children}</HighlightContext.Provider>
    </MentionHighlightSuppressedContext.Provider>
  );
}

export function NotificationText({
  text,
  node,
  render,
  linkifyOpts,
  highlightRegex,
}: {
  text: string;
  node?: DomText;
  render: (text: string) => ReactNode;
  linkifyOpts?: Opts;
  highlightRegex?: RegExp;
}) {
  const terms = useContext(HighlightContext);
  const ranges = node ? htmlTextHighlightRanges(node, terms) : textHighlightRanges(text, terms);
  let searchRanges: ReturnType<typeof searchTextRanges> = [];
  if (highlightRegex)
    searchRanges = node
      ? htmlSearchTextRanges(node, highlightRegex)
      : searchTextRanges(text, highlightRegex);
  const renderRange = (start: number, end: number): ReactNode => {
    // Determine both kinds of matches on the unsplit text, then compose their
    // overlapping intervals. A keyword or URL cannot break a search phrase.
    const edges = [
      ...new Set([
        start,
        end,
        ...[...ranges, ...searchRanges]
          .flatMap((range) => [range.start, range.end])
          .filter((at) => at > start && at < end),
      ]),
    ].sort((a, b) => a - b);
    const children = edges.slice(0, -1).map((left, i) => {
      const right = edges[i + 1];
      let child = render(text.slice(left, right));
      if (searchRanges.some((range) => range.start <= left && range.end >= right))
        child = <span className={css.highlightText}>{child}</span>;
      if (ranges.some((range) => range.start <= left && range.end >= right))
        child = <mark className={css.NotificationTextMatch}>{child}</mark>;
      return <React.Fragment key={left}>{child}</React.Fragment>;
    });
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
