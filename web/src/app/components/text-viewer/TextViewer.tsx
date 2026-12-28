import React, { CSSProperties, useMemo } from 'react';
import classNames from 'classnames';
import { ErrorBoundary } from 'react-error-boundary';
import { Box, Chip, Header, Icon, IconButton, Icons, Scroll, Text, as } from 'folds';
import { CodeText } from '../../plugins/code-colors/CodeText';
import { countLines } from '../../plugins/code-colors/colored';
import { usePushNotice } from '../../hooks/useNotice';
import { useTimeoutToggle } from '../../hooks/useTimeoutToggle';
import { copyToClipboard } from '../../utils/dom';
import * as css from './TextViewer.css';

/** More lines than most windows show: they have their colors from the start. */
const LINES_AT_FIRST = 80;

function CopyAll({ text }: { text: string }) {
  const notify = usePushNotice();
  const [copied, sayCopied] = useTimeoutToggle();
  const copy = async () => {
    if (await copyToClipboard(text)) sayCopied();
    else notify('Could not copy the text.', 'error');
  };
  return (
    <Chip
      className={css.Copy}
      variant={copied ? 'Success' : 'Primary'}
      radii="300"
      onClick={copy}
      before={copied && <Icon size="50" src={Icons.Check} />}
    >
      <Text size="B300">{copied ? 'Copied' : 'Copy All'}</Text>
    </Chip>
  );
}

/** The text with its colors, and the number of each line beside it. */
function NumberedText({ text, langName }: { text: string; langName: string }) {
  const digits = useMemo(() => Math.max(2, String(countLines(text)).length), [text]);
  return (
    <Text
      as="pre"
      size="T400"
      className={classNames(css.Lines, 'code-wraps')}
      style={{ '--code-gutter': `calc(${digits}ch + 12px)` } as CSSProperties}
      // With the focus in it, the arrow keys scroll it.
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
    >
      <ErrorBoundary fallback={<code>{text}</code>}>
        <CodeText
          className={`language-${langName}`}
          code={text}
          language={langName}
          firstLines={LINES_AT_FIRST}
          numbered
        />
      </ErrorBoundary>
    </Text>
  );
}

export type TextViewerProps = {
  name: string;
  text: string;
  /** The language it is colored as; an empty text for none. */
  langName: string;
  requestClose: () => void;
};

/** Shows a text to read, and copies it. */
export const TextViewer = as<'div', TextViewerProps>(
  ({ className, name, text, langName, requestClose, ...props }, ref) => (
    <Box className={classNames(css.Viewer, className)} direction="Column" {...props} ref={ref}>
      <Header className={css.Bar} size="400">
        <IconButton size="300" radii="300" onClick={requestClose} aria-label="Close">
          <Icon size="50" src={Icons.ArrowLeft} />
        </IconButton>
        <div className={css.Name}>
          <Text size="T300" truncate>
            {name}
          </Text>
        </div>
        <CopyAll text={text} />
      </Header>
      <div className={css.Page}>
        <Scroll variant="Background" visibility="Hover" hideTrack data-code-scroll>
          <NumberedText text={text} langName={langName} />
        </Scroll>
      </div>
    </Box>
  )
);
