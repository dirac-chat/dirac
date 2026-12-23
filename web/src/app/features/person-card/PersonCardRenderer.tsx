import React, { ReactNode, RefObject, useLayoutEffect, useRef } from 'react';
import { Portal, usePopOutContainer } from 'folds';
import { DialogTrap } from '../../components/DialogTrap';
import { Drawer } from '../../components/drawer/Drawer';
import { DialogErrorBoundary } from '../../components/error-boundary';
import { ProfileRoomProvider } from '../../components/user-profile/context';
import { navigateAfterModalHistory } from '../../hooks/useModalHistoryClose';
import { useMenuInDrawer } from '../../hooks/usePointerInput';
import { OpenPersonCard, useClosePersonCard, useOpenedPersonCard } from '../../state/personCard';
import { returnPlace } from '../../utils/dialogFocus';
import { AsWithLists } from '../preferences/As';
import { PersonCard } from './PersonCard';
import { Placed, afterResize, placeBeside, within } from './placing';
import { WayOut, useWaysOut } from './useWaysOut';
import { CARD_NAME_ID } from './Who';
import * as css from './card.css';

/** There is one card at a time. */
const CARD_ID = 'person-card';

/** For how long after a press the card's height is taken to change because of it. */
const ACT_MS = 400;

const windowSize = () => ({ width: window.innerWidth, height: window.innerHeight });

/** Keeps the card beside what was pressed, and all of it in the window. */
const usePlace = (opened: OpenPersonCard, frame: RefObject<HTMLDivElement | null>) => {
  const actedAt = useRef(-Infinity);
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return undefined;
    const size = () => element.getBoundingClientRect();
    const strip = element.querySelector(`.${css.Strip}`);
    const stripHeight = () => strip?.getBoundingClientRect().height ?? 0;
    let { height } = size();
    let banner = stripHeight();
    let placed = placeBeside(opened.beside, opened.side, size(), windowSize());
    const move = (next: Placed) => {
      placed = next;
      element.style.left = `${placed.left}px`;
      element.style.top = `${placed.top}px`;
    };
    move(placed);
    // Runs before what grew is painted: the card moves with its height.
    const observer = new ResizeObserver(() => {
      const card = size();
      if (card.height === height) return;
      const byUser = performance.now() - actedAt.current < ACT_MS;
      const grown = { by: card.height - height, ofBanner: stripHeight() - banner };
      move(afterResize(placed, grown, card, windowSize(), byUser));
      height = card.height;
      banner = stripHeight();
    });
    observer.observe(element);
    const stay = () => move({ ...placed, ...within(placed, size(), windowSize()) });
    window.addEventListener('resize', stay);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', stay);
    };
  }, [opened, frame]);
  return () => {
    actedAt.current = performance.now();
  };
};

function BesideCard({
  opened,
  frame,
  leaving,
  onClose,
  children,
}: {
  opened: OpenPersonCard;
  frame: RefObject<HTMLDivElement | null>;
  /** Whether the card closes to go somewhere, which then has the focus. */
  leaving: RefObject<boolean>;
  onClose: () => void;
  children: ReactNode;
}) {
  const acted = usePlace(opened, frame);
  return (
    <Portal container={usePopOutContainer()}>
      <DialogTrap
        startAtFrame
        requestClose={onClose}
        focusTrapOptions={{
          setReturnFocus: (before) =>
            (!leaving.current && returnPlace(frame.current, before as Element)) || false,
        }}
      >
        <div
          ref={frame}
          className={`${css.Place} ${css.Frame}`}
          id={CARD_ID}
          role="dialog"
          aria-label="Profile"
          aria-labelledby={`${CARD_ID} ${CARD_NAME_ID}`}
          tabIndex={-1}
          data-testid="user-profile"
          onPointerDownCapture={acted}
          onKeyDownCapture={acted}
        >
          {children}
        </div>
      </DialogTrap>
    </Portal>
  );
}

function OpenedCard({ opened }: { opened: OpenPersonCard }) {
  const close = useClosePersonCard();
  const sheet = useMenuInDrawer(opened);
  const frame = useRef<HTMLDivElement>(null);
  const leaving = useRef(false);

  // A sheet has its own step in the history, which goes before anything else
  // is opened: Back would lead to it otherwise.
  const go = useWaysOut(opened.who);
  const leave = (way?: WayOut) => {
    leaving.current = way !== undefined;
    navigateAfterModalHistory(() => {
      close();
      if (way) go(way);
    });
  };
  const { who } = opened;
  const content = (
    <ProfileRoomProvider value={opened.roomId}>
      <PersonCard
        key={`${who?.account} ${opened.roomId} ${opened.userId}`}
        userId={opened.userId}
        rootRef={frame}
        onLeave={leave}
      />
    </ProfileRoomProvider>
  );
  // What is seen and done on it is the account's that looks.
  const card = who ? <AsWithLists who={who}>{content}</AsWithLists> : content;
  if (!sheet) {
    return (
      <BesideCard opened={opened} frame={frame} leaving={leaving} onClose={close}>
        {card}
      </BesideCard>
    );
  }
  return (
    <Drawer
      open
      requestClose={close}
      scope="person-card"
      label="Profile"
      nameId={CARD_NAME_ID}
      toTheTop
    >
      <div ref={frame} className={css.Sheet} data-sheet tabIndex={-1} data-testid="user-profile">
        {card}
      </div>
    </Drawer>
  );
}

/** The card of a person, wherever in the app it was opened from. */
export function PersonCardRenderer() {
  const opened = useOpenedPersonCard();
  const close = useClosePersonCard();
  if (!opened) return null;
  return (
    <DialogErrorBoundary label="Profile" onClose={close} resetKeys={[opened]}>
      <OpenedCard opened={opened} />
    </DialogErrorBoundary>
  );
}
