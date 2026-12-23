/* eslint-disable jsx-a11y/no-noninteractive-element-interactions */
import React, { CSSProperties, ComponentProps, HTMLAttributes, forwardRef, useMemo } from 'react';
import classNames from 'classnames';
import { Box, Chip, Header, Icon, IconButton, Icons, Scroll, Text, as } from 'folds';
import { ErrorBoundary } from 'react-error-boundary';
import * as css from './TextViewer.css';
import { copyToClipboard } from '../../utils/dom';
import { useTimeoutToggle } from '../../hooks/useTimeoutToggle';
import { usePushNotice } from '../../hooks/useNotice';
import { CodeText } from '../../plugins/code-colors/CodeText';
import { countLines } from '../../plugins/code-colors/colored';

/** As many lines as a large screen shows; the rest are colored as they are reached. */
const FIRST_LINES = 80;

type TextViewerContentProps = {
  text: string;
  langName: string;
  size?: ComponentProps<typeof Text>['size'];
  /** Whether each line has its number beside it. */
  numbered?: boolean;
} & HTMLAttributes<HTMLPreElement>;
export const TextViewerContent = forwardRef<HTMLPreElement, TextViewerContentProps>(
  ({ text, langName, size, numbered, className, ...props }, ref) => (
    <Text
      as="pre"
      size={size}
      className={classNames(css.TextViewerPre, 'code-wraps', className)}
      // For scrolling with the keyboard.
      tabIndex={0}
      {...props}
      ref={ref}
    >
      <ErrorBoundary fallback={<code>{text}</code>}>
        <CodeText
          className={`language-${langName}`}
          code={text}
          language={langName}
          firstLines={FIRST_LINES}
          numbered={numbered}
        />
      </ErrorBoundary>
    </Text>
  )
);

export type TextViewerProps = {
  name: string;
  text: string;
  langName: string;
  requestClose: () => void;
};

export const TextViewer = as<'div', TextViewerProps>(
  ({ className, name, text, langName, requestClose, ...props }, ref) => {
    const [copied, setCopied] = useTimeoutToggle();
    const pushNotice = usePushNotice();
    const handleCopy = () => {
      copyToClipboard(text).then((done) => {
        if (done) setCopied();
        else pushNotice('Could not copy the text.', 'error');
      });
    };
    const digits = useMemo(() => Math.max(2, String(countLines(text)).length), [text]);

    return (
      <Box
        className={classNames(css.TextViewer, className)}
        direction="Column"
        {...props}
        ref={ref}
      >
        <Header className={css.TextViewerHeader} size="400">
          <Box grow="Yes" alignItems="Center" gap="200">
            <IconButton size="300" radii="300" onClick={requestClose} aria-label="Close">
              <Icon size="50" src={Icons.ArrowLeft} />
            </IconButton>
            <Text size="T300" truncate>
              {name}
            </Text>
          </Box>
          <Box shrink="No" alignItems="Center" gap="200">
            <Chip
              variant={copied ? 'Success' : 'Primary'}
              radii="300"
              onClick={handleCopy}
              before={copied && <Icon size="50" src={Icons.Check} />}
            >
              <Text size="B300">{copied ? 'Copied' : 'Copy All'}</Text>
            </Chip>
          </Box>
        </Header>

        <Box
          grow="Yes"
          className={css.TextViewerContent}
          justifyContent="Center"
          alignItems="Center"
        >
          <Scroll hideTrack variant="Background" visibility="Hover" data-code-scroll>
            <TextViewerContent
              className={css.TextViewerNumbered}
              style={{ '--code-gutter': `calc(${digits}ch + 12px)` } as CSSProperties}
              text={text}
              langName={langName}
              numbered
            />
          </Scroll>
        </Box>
      </Box>
    );
  }
);
