/* eslint-disable jsx-a11y/alt-text */
import React, {
  ComponentProps,
  ComponentPropsWithoutRef,
  ReactEventHandler,
  ReactNode,
  Suspense,
  useMemo,
  useState,
} from 'react';
import parse, {
  Element,
  Text as DOMText,
  DOMNode,
  HTMLReactParserOptions,
  attributesToProps,
  domToReact,
} from 'html-react-parser';
import sanitizeHtml from 'sanitize-html';
import classNames from 'classnames';
import { Box, Chip, config, Header, Icon, IconButton, Icons, Scroll, Text, toRem } from 'folds';
import { IntermediateRepresentation, Opts as LinkifyOpts, OptFn } from 'linkifyjs';
import { ErrorBoundary } from 'react-error-boundary';
import { ChildNode } from 'domhandler';
import {
  codeBlockAttribs,
  codeBlocksAround,
  extractTextFromChildren,
  spoilerReason,
} from './htmlNodes';
import { CustomEmoji } from '../components/message/CustomEmoji';
import { InlinePicture } from '../components/message/InlinePicture';
import { NotificationText, useMentionHighlightSuppressed } from '../components/NotificationText';
import * as css from '../styles/CustomHtml.css';
import { getMxIdLocalPart } from '../utils/matrix';
import { trimReplyFromFormattedBody } from '../utils/room';
import { ADDRESS_OR_EMOJI_REG_G, sanitizeForRegex } from '../utils/regex';
import { getHexcodeForEmoji, getShortcodeFor } from './emoji';
import { findAndReplace } from '../utils/findAndReplace';
import {
  parseMatrixToRoom,
  parseMatrixToRoomEvent,
  parseMatrixToUser,
  testMatrixTo,
} from './matrix-to';
import { onEnterOrSpace } from '../utils/keyboard';
import { copyToClipboard, tryDecodeURIComponent } from '../utils/dom';
import { useTimeoutToggle } from '../hooks/useTimeoutToggle';
import { LazyPartCatcher, lazyPart } from '../components/lazy-part';
import type { NotificationPrism } from './react-prism/ReactPrism';

const ReactPrism = lazyPart<ComponentProps<typeof NotificationPrism>>(() =>
  import('./react-prism/ReactPrism').then((module) => module.NotificationPrism)
);

export const LINKIFY_OPTS: LinkifyOpts = {
  attributes: {
    target: '_blank',
    rel: 'noreferrer noopener',
  },
  validate: {
    url: (value) => /^(https|http|ftp|mailto|magnet)?:/.test(value),
  },
  ignoreTags: ['span'],
};

export const makeMentionCustomProps = (
  handleMentionClick?: ReactEventHandler<HTMLElement>,
  content?: string
): ComponentPropsWithoutRef<'a'> =>
  ({
    style: { cursor: 'pointer' },
    target: '_blank',
    rel: 'noreferrer noopener',
    role: 'link',
    'data-internal-mention': handleMentionClick ? 'true' : undefined,
    tabIndex: handleMentionClick ? 0 : -1,
    onKeyDown: handleMentionClick ? onEnterOrSpace(handleMentionClick) : undefined,
    onClick: handleMentionClick,
    children: content,
  } as ComponentPropsWithoutRef<'a'>);

/**
 * What rendering a message needs to know about the account and its rooms:
 * who the user is, what rooms and members are called, and where media loads
 * from.
 */
export type MessageRenderContext = {
  userId: string | null;
  /** A room the account is in, by ID or alias. */
  room(roomIdOrAlias: string): { roomId: string; name: string } | undefined;
  /** The display name of a member of the room the message is shown in. */
  memberName(userId: string): string | undefined;
  /**
   * Draws a mentioned member's name so that it follows the member (it arrives
   * with the member list, or changes); `fallback` is the name known now, or
   * the user ID's local part. Without it the name is `memberName` as drawn.
   */
  renderMemberName?(userId: string, fallback: string): ReactNode;
  /** The address an `mxc://` URI loads from. */
  mediaUrl(mxcUrl: string): string | null;
};

function UserMentionPill({
  href,
  userId,
  selfHighlight,
  label,
  customProps,
}: {
  href: string;
  userId: string;
  selfHighlight: boolean;
  label: ReactNode;
  customProps: ComponentPropsWithoutRef<'a'>;
}) {
  const suppressed = useMentionHighlightSuppressed();
  const highlighted = selfHighlight && !suppressed;
  return (
    <a
      href={href}
      {...customProps}
      className={css.Mention({ highlight: highlighted })}
      data-mention-id={userId}
      data-mention-highlight={highlighted ? 'true' : undefined}
    >
      @{label}
    </a>
  );
}

export const renderMention = (
  context: MessageRenderContext,
  currentRoomId: string | undefined,
  href: string,
  customProps: ComponentPropsWithoutRef<'a'>
) => {
  const userId = parseMatrixToUser(href);
  if (userId) {
    const label = context.renderMemberName
      ? context.renderMemberName(
          userId,
          context.memberName(userId) ?? getMxIdLocalPart(userId) ?? userId
        )
      : context.memberName(userId) ?? getMxIdLocalPart(userId);
    return (
      <UserMentionPill
        href={href}
        userId={userId}
        selfHighlight={context.userId === userId}
        label={label}
        customProps={customProps}
      />
    );
  }

  const matrixToRoom = parseMatrixToRoom(href);
  if (matrixToRoom) {
    const { roomIdOrAlias, viaServers } = matrixToRoom;
    const mentionRoom = context.room(roomIdOrAlias);

    const fallbackContent = mentionRoom ? `#${mentionRoom.name}` : roomIdOrAlias;

    return (
      <a
        href={href}
        {...customProps}
        className={css.Mention({
          highlight: currentRoomId === (mentionRoom?.roomId ?? roomIdOrAlias),
        })}
        data-mention-id={mentionRoom?.roomId ?? roomIdOrAlias}
        data-mention-via={viaServers?.join(',')}
      >
        {customProps.children ? customProps.children : fallbackContent}
      </a>
    );
  }

  const matrixToRoomEvent = parseMatrixToRoomEvent(href);
  if (matrixToRoomEvent) {
    const { roomIdOrAlias, eventId, threadRootId, viaServers } = matrixToRoomEvent;
    const mentionRoom = context.room(roomIdOrAlias);

    return (
      <a
        href={href}
        {...customProps}
        className={css.Mention({
          highlight: currentRoomId === (mentionRoom?.roomId ?? roomIdOrAlias),
        })}
        data-mention-id={mentionRoom?.roomId ?? roomIdOrAlias}
        data-mention-event-id={eventId}
        data-mention-thread-root-id={threadRootId}
        data-mention-via={viaServers?.join(',')}
      >
        {customProps.children
          ? customProps.children
          : `${threadRootId ? 'Thread message' : 'Message'}: ${
              mentionRoom ? `#${mentionRoom.name}` : roomIdOrAlias
            }`}
      </a>
    );
  }

  return undefined;
};

export const factoryRenderLinkifyWithMention = (
  mentionRender: (href: string) => React.JSX.Element | undefined
): OptFn<(ir: IntermediateRepresentation) => any> => {
  const render: OptFn<(ir: IntermediateRepresentation) => any> = ({
    tagName,
    attributes,
    content,
  }) => {
    if (tagName === 'a' && testMatrixTo(tryDecodeURIComponent(attributes.href))) {
      const mention = mentionRender(tryDecodeURIComponent(attributes.href));
      if (mention) return mention;
    }

    return <a {...attributes}>{content}</a>;
  };
  return render;
};

export const scaleSystemEmoji = (text: string): (string | React.JSX.Element)[] => {
  const parts: (string | React.JSX.Element)[] = [];
  let end = 0;
  Array.from(text.matchAll(ADDRESS_OR_EMOJI_REG_G)).forEach(({ 1: emoji, index = 0 }) => {
    if (!emoji) return;
    parts.push(text.slice(end, index));
    parts.push(
      <span key={`scaleSystemEmoji-${parts.length}`} className={css.EmoticonBase}>
        <span className={css.Emoticon()} title={getShortcodeFor(getHexcodeForEmoji(emoji))}>
          {emoji}
        </span>
      </span>
    );
    end = index + emoji.length;
  });
  parts.push(text.slice(end));
  return parts;
};

// Render a reply preview from a formatted body, keeping spoiler contents
// censored. The plain `body` has no spoiler markup, so deriving the preview
// from it would leak spoilered text. We strip the formatted body down to plain
// text plus spoiler spans, then render those spans hidden and non-interactive.
export const scaleSystemEmojiWithSpoilers = (formattedBody: string): ReactNode => {
  const onlySpoilers = sanitizeHtml(
    trimReplyFromFormattedBody(formattedBody).replace(/<br\s*\/?>/gi, ' '),
    {
      allowedTags: ['span'],
      allowedAttributes: { span: ['data-mx-spoiler'] },
      disallowedTagsMode: 'discard',
    }
  );

  const opts: HTMLReactParserOptions = {
    replace: (domNode) => {
      if (domNode instanceof DOMText) {
        return <>{scaleSystemEmoji(domNode.data)}</>;
      }
      const reason = spoilerReason(domNode);
      if (reason !== undefined) {
        return (
          <span className={css.Spoiler({ active: true })} title={reason || undefined}>
            {domToReact((domNode as Element).children as DOMNode[], opts)}
          </span>
        );
      }
      return undefined;
    },
  };

  return parse(onlySpoilers, opts);
};

export const makeHighlightRegex = (highlights: string[]): RegExp | undefined => {
  const pattern = highlights.map(sanitizeForRegex).join('|');
  if (!pattern) return undefined;
  return new RegExp(pattern, 'gi');
};

export const highlightText = (
  regex: RegExp,
  data: (string | React.JSX.Element)[]
): (string | React.JSX.Element)[] =>
  data.flatMap((text) => {
    if (typeof text !== 'string') return text;

    return findAndReplace(
      text,
      regex,
      (match, pushIndex) => (
        <span key={`highlight-${pushIndex}`} className={css.highlightText}>
          {match[0]}
        </span>
      ),
      (txt) => txt
    );
  });

export function CodeBlock({ children, content }: { children: ChildNode[]; content: ReactNode }) {
  const attribs = codeBlockAttribs(children);
  const languageClass = attribs?.class;
  const customLabel = attribs?.['data-label'];
  const language =
    languageClass && languageClass.startsWith('language-')
      ? languageClass.replace('language-', '')
      : languageClass;

  const LINE_LIMIT = 14;
  const largeCodeBlock = useMemo(
    () => extractTextFromChildren(children).split('\n').length > LINE_LIMIT,
    [children]
  );

  const [expanded, setExpand] = useState(false);
  const [copied, setCopied] = useTimeoutToggle();

  const handleCopy = () => {
    copyToClipboard(extractTextFromChildren(children));
    setCopied();
  };

  const toggleExpand = () => {
    setExpand(!expanded);
  };

  return (
    <Text size="T300" as="pre" className={css.CodeBlock}>
      <Header data-copy="skip" variant="Surface" size="400" className={css.CodeBlockHeader}>
        <Box grow="Yes">
          <Text size="L400" truncate>
            {customLabel ?? language ?? 'Code'}
          </Text>
        </Box>
        <Box shrink="No" gap="200">
          <Chip
            variant={copied ? 'Success' : 'Surface'}
            fill="None"
            radii="Pill"
            onClick={handleCopy}
            before={copied && <Icon size="50" src={Icons.Check} />}
          >
            <Text size="B300">{copied ? 'Copied' : 'Copy'}</Text>
          </Chip>
          {largeCodeBlock && (
            <IconButton
              size="300"
              variant="SurfaceVariant"
              outlined
              radii="300"
              onClick={toggleExpand}
              aria-label={expanded ? 'Collapse' : 'Expand'}
            >
              <Icon size="50" src={expanded ? Icons.ChevronTop : Icons.ChevronBottom} />
            </IconButton>
          )}
        </Box>
      </Header>
      <Scroll
        style={{
          maxHeight: largeCodeBlock && !expanded ? toRem(300) : undefined,
          paddingBottom: largeCodeBlock ? config.space.S400 : undefined,
        }}
        direction="Both"
        variant="SurfaceVariant"
        size="300"
        visibility="Hover"
        hideTrack
      >
        <div id="code-block-content" className={css.CodeBlockInternal}>
          {content}
        </div>
      </Scroll>
      {largeCodeBlock && !expanded && <Box className={css.CodeBlockBottomShadow} />}
    </Text>
  );
}

type HtmlParserParams = {
  linkifyOpts: LinkifyOpts;
  highlightRegex?: RegExp;
  handleSpoilerClick?: ReactEventHandler<HTMLElement>;
  handleMentionClick?: ReactEventHandler<HTMLElement>;
  useAuthentication?: boolean;
};

export const getHtmlParser = (
  context: MessageRenderContext,
  roomId: string | undefined,
  params: HtmlParserParams
): HTMLReactParserOptions => {
  const renderPlainText = (text: string) => text;
  const renderBlockCode = (
    block: Element,
    code: string,
    props: ComponentPropsWithoutRef<'code'>
  ) => {
    const { nodes, parts } = codeBlocksAround(block);
    let lang = props.className;
    if (lang === 'language-rs') lang = 'language-rust';
    else if (lang === 'language-js') lang = 'language-javascript';
    else if (lang === 'language-ts') lang = 'language-typescript';
    const fallback = (
      <code {...props}>
        <NotificationText
          text={code}
          render={renderPlainText}
          highlightRegex={params.highlightRegex}
        />
      </code>
    );
    return (
      <ErrorBoundary fallback={fallback}>
        {/* Without the highlighter's code the block shows plain; the next block loads it again. */}
        <LazyPartCatcher fallback={() => fallback}>
          <Suspense fallback={fallback}>
            <ReactPrism
              code={code}
              parts={parts}
              index={nodes.indexOf(block)}
              codeProps={{ ...props, className: lang }}
              renderText={renderPlainText}
              highlightRegex={params.highlightRegex}
            />
          </Suspense>
        </LazyPartCatcher>
      </ErrorBoundary>
    );
  };
  const opts: HTMLReactParserOptions = {
    replace: (domNode) => {
      if (domNode instanceof Element && 'name' in domNode) {
        const { name, attribs } = domNode;
        // An element parsed from HTML holds only these kinds of nodes.
        const children = domNode.children as DOMNode[];
        // The attributes read below come from the HTML as text.
        const props = attributesToProps(attribs) as ReturnType<typeof attributesToProps> &
          Record<string, string>;

        if (name === 'h1') {
          return (
            <Text {...props} className={css.Heading} size="H2">
              {domToReact(children, opts)}
            </Text>
          );
        }

        if (name === 'h2') {
          return (
            <Text {...props} className={css.Heading} size="H3">
              {domToReact(children, opts)}
            </Text>
          );
        }

        if (name === 'h3') {
          return (
            <Text {...props} className={css.Heading} size="H4">
              {domToReact(children, opts)}
            </Text>
          );
        }

        if (name === 'h4') {
          return (
            <Text {...props} className={css.Heading} size="H4">
              {domToReact(children, opts)}
            </Text>
          );
        }

        if (name === 'h5') {
          return (
            <Text {...props} className={css.Heading} size="H5">
              {domToReact(children, opts)}
            </Text>
          );
        }

        if (name === 'h6') {
          return (
            <Text {...props} className={css.Heading} size="H6">
              {domToReact(children, opts)}
            </Text>
          );
        }

        if (name === 'p') {
          return (
            <Text {...props} className={classNames(css.Paragraph, css.MarginSpaced)} size="Inherit">
              {domToReact(children, opts)}
            </Text>
          );
        }

        if (name === 'pre') {
          const codeAttribs = codeBlockAttribs(children);
          const codeProps = codeAttribs ? attributesToProps(codeAttribs) : {};
          return (
            <CodeBlock
              content={renderBlockCode(domNode, extractTextFromChildren(children), codeProps)}
            >
              {children}
            </CodeBlock>
          );
        }

        if (name === 'blockquote') {
          return (
            <Text {...props} size="Inherit" as="blockquote" className={css.BlockQuote}>
              {domToReact(children, opts)}
            </Text>
          );
        }

        if (name === 'ul') {
          return (
            <ul {...props} className={css.List}>
              {domToReact(children, opts)}
            </ul>
          );
        }
        if (name === 'ol') {
          return (
            <ol {...props} className={css.List}>
              {domToReact(children, opts)}
            </ol>
          );
        }

        if (name === 'code') {
          return (
            <Text as="code" size="T300" className={css.Code} {...props}>
              <NotificationText
                text={extractTextFromChildren(children)}
                render={renderPlainText}
                highlightRegex={params.highlightRegex}
              />
            </Text>
          );
        }

        if (name === 'a' && testMatrixTo(tryDecodeURIComponent(props.href))) {
          const content = children.find((child) => !(child instanceof DOMText))
            ? undefined
            : children.map((c) => (c instanceof DOMText ? c.data : '')).join();

          const mention = renderMention(
            context,
            roomId,
            tryDecodeURIComponent(props.href),
            makeMentionCustomProps(params.handleMentionClick, content)
          );

          if (mention) return mention;
        }

        if (name === 'span' && 'data-mx-spoiler' in props) {
          return (
            <span
              {...props}
              role="button"
              tabIndex={params.handleSpoilerClick ? 0 : -1}
              onKeyDown={params.handleSpoilerClick}
              onClick={params.handleSpoilerClick}
              className={css.Spoiler()}
              aria-pressed
              style={{ cursor: 'pointer' }}
            >
              {domToReact(children, opts)}
            </span>
          );
        }

        if (name === 'img') {
          const htmlSrc = context.mediaUrl(props.src);
          if (htmlSrc && props.src.startsWith('mxc://') === false) {
            return (
              <a href={htmlSrc} target="_blank" rel="noreferrer noopener">
                {props.alt || props.title || htmlSrc}
              </a>
            );
          }
          if (htmlSrc && 'data-mx-emoticon' in props) {
            return <CustomEmoji {...props} mxc={props.src} size={64} roomId={roomId} />;
          }
          if (htmlSrc) {
            const { src, alt, title, width, height } = props;
            const picture = { mxc: src, alt, title, width, height, roomId };
            return <InlinePicture key={src} {...picture} />;
          }
        }
      }

      if (domNode instanceof DOMText) {
        const linkify =
          !(domNode.parent && 'name' in domNode.parent && domNode.parent.name === 'code') &&
          !(domNode.parent && 'name' in domNode.parent && domNode.parent.name === 'a');

        const jsx = (
          <NotificationText
            text={domNode.data}
            node={domNode}
            linkifyOpts={linkify ? params.linkifyOpts : undefined}
            highlightRegex={params.highlightRegex}
            render={scaleSystemEmoji}
          />
        );

        return jsx;
      }
      return undefined;
    },
  };
  return opts;
};
