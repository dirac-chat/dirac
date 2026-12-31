import React, { ReactNode, useEffect, useRef } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import classNames from 'classnames';
import { Box, Icon, IconButton, IconSrc, Icons, Modal, Text } from 'folds';
import { Page, PageHeader } from './page';
import { BoxSize, useFrameLook } from './FullScreenView';
import { useModalHistoryClose } from '../hooks/useModalHistoryClose';
import { setOverlayBackHandler } from '../pages/client/androidBack';
import {
  DIALOG_FRAME_ATTRIBUTE,
  inTheMiddleOfWriting,
  letWritingGoOn,
  focusedBefore,
  openedFrom,
  othersGiveBack,
  returnPlace,
} from '../utils/dialogFocus';
import * as css from './PhonePage.css';

export type PhonePageProps = {
  title: string;
  /** Names the page's own history entry. */
  scope: string;
  /** Without it the page can only be left through what it shows. */
  onClose?: () => void;
  children: ReactNode;
  /** Drawn large above the content, with the color of what the page says. */
  icon?: IconSrc | null;
  tone?: css.HeroToneName;
  /** Above every other surface, whenever those opened. */
  above?: boolean;
  testId?: string;
  /** Told to the tests, for a page that goes through phases. */
  phase?: string;
  /** See `FullScreenView`. */
  boxed?: BoxSize;
  fits?: boolean;
};

/**
 * One step of a flow as a full page of the phone: its title and the way back
 * in a header as Settings has it, what it says under that, and what to do
 * (`Actions`) at its end, within reach above the keyboard. The page reaches
 * under the system bars and keeps its content clear of them.
 */
export function PhonePage({
  title,
  scope,
  onClose,
  children,
  icon,
  tone = 'Primary',
  above = false,
  testId,
  phase,
  boxed,
  fits,
}: PhonePageProps) {
  const look = useFrameLook(boxed, fits);
  const contentRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLElement | null>(null);
  // Before a field of the page asks for the focus.
  const beforeRef = useRef<Element | null | undefined>(undefined);
  if (beforeRef.current === undefined) beforeRef.current = focusedBefore();
  /** Stops waiting for the user to pause in what they write (`letWritingGoOn`). */
  const stopWaitingRef = useRef<() => void>(() => undefined);
  // The way back changes as the page goes through its phases.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useModalHistoryClose(scope, () => onCloseRef.current?.());
  // Android's Back closes this page before anything under it, and does
  // nothing while it can only be left through what it shows.
  useEffect(
    () =>
      setOverlayBackHandler(
        () => {
          onCloseRef.current?.();
          return true;
        },
        { beforeModalHistory: true }
      ),
    []
  );

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onCloseRef.current?.();
      }}
    >
      <Dialog.Portal>
        <Dialog.Content
          asChild
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            // A field that asked for the focus has it already. Nothing else
            // takes it, so that the keyboard opens only when asked for.
            event.preventDefault();
            const content = contentRef.current;
            if (!content) return;
            frameRef.current = content;
            openedFrom(content, beforeRef.current ?? null);
            const takeFocus = () => {
              stopWaitingRef.current();
              stopWaitingRef.current = () => undefined;
              if (!content.contains(document.activeElement)) content.focus();
            };
            if (above && inTheMiddleOfWriting()) stopWaitingRef.current = letWritingGoOn(takeFocus);
            else takeFocus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            stopWaitingRef.current();
            const before = beforeRef.current ?? null;
            if (!othersGiveBack(frameRef.current, before))
              returnPlace(frameRef.current, before)?.focus();
          }}
          onPointerDownOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => event.stopPropagation()}
        >
          <Modal
            ref={contentRef}
            tabIndex={-1}
            aria-modal
            data-mobile-fullscreen
            {...{ [DIALOG_FRAME_ATTRIBUTE]: '' }}
            data-testid={testId}
            data-phase={phase}
            className={classNames(look.className, above && css.Above)}
            size={look.size}
            variant="Surface"
          >
            <Page>
              <PageHeader outlined={false} className={css.Head}>
                <Box grow="Yes" alignItems="Center" gap="200">
                  <Box grow="Yes">
                    <Dialog.Title asChild>
                      <Text as="h2" size="H3" className={css.Title}>
                        {title}
                      </Text>
                    </Dialog.Title>
                  </Box>
                  {onClose && (
                    <Box shrink="No">
                      <IconButton onClick={onClose} variant="Surface" aria-label="Close">
                        <Icon src={Icons.ArrowLeft} />
                      </IconButton>
                    </Box>
                  )}
                </Box>
              </PageHeader>
              <div className={css.Scroller}>
                <div className={css.Body}>
                  {icon && (
                    <div className={classNames(css.Hero, css.HeroTone[tone])} aria-hidden>
                      <Icon src={icon} size="600" filled />
                    </div>
                  )}
                  {children}
                </div>
              </div>
            </Page>
          </Modal>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** What the user can do, at the end of a phone's page; see `PhonePage`. */
export function Actions({ children }: { children: ReactNode }) {
  return <div className={css.Actions}>{children}</div>;
}

/** The button that sends a form which goes on under it; see `PhonePage`. */
export function Submit({ children }: { children: ReactNode }) {
  return <div className={css.Submit}>{children}</div>;
}

/** The class of a form, or another box, that is all a phone's page shows. */
export const pageFill = css.Fill;

/** The class of the last, quiet choice of a step, at the end of a phone's page. */
export const pageEnd = css.End;
