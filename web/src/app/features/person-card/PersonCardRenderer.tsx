import React, { ReactNode, RefObject, useLayoutEffect, useRef, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Portal, usePopOutContainer } from 'folds';
import { Drawer } from '../../components/drawer/Drawer';
import { DialogErrorBoundary } from '../../components/error-boundary';
import { SettingsModal } from '../../components/SettingsModal';
import { ProfileRoomProvider } from '../../components/user-profile/context';
import { navigateAfterModalHistory } from '../../hooks/useModalHistoryClose';
import { useMenuInDrawer } from '../../hooks/usePointerInput';
import { OpenPersonCard, useClosePersonCard, useOpenedPersonCard } from '../../state/personCard';
import { stopPropagation } from '../../utils/keyboard';
import { Settings, SettingsPages } from '../settings';
import { PersonCard } from './PersonCard';
import { Placed, afterResize, placeBeside, within } from './placing';
import { WayOut, useWaysOut } from './useWaysOut';
import * as css from './card.css';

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
      <FocusTrap
        focusTrapOptions={{
          initialFocus: () => frame.current ?? false,
          fallbackFocus: () => frame.current ?? document.body,
          onDeactivate: onClose,
          clickOutsideDeactivates: true,
          escapeDeactivates: stopPropagation,
          setReturnFocus: (before) => (leaving.current ? false : before),
        }}
      >
        <div
          ref={frame}
          className={`${css.Place} ${css.Frame}`}
          role="dialog"
          aria-label="Profile"
          tabIndex={-1}
          data-testid="user-profile"
          onPointerDownCapture={acted}
          onKeyDownCapture={acted}
        >
          {children}
        </div>
      </FocusTrap>
    </Portal>
  );
}

function OpenedCard({
  opened,
  openOwnProfile,
}: {
  opened: OpenPersonCard;
  openOwnProfile: () => void;
}) {
  const close = useClosePersonCard();
  const sheet = useMenuInDrawer(opened);
  const frame = useRef<HTMLDivElement>(null);
  const leaving = useRef(false);

  // A sheet has its own step in the history, which goes before anything else
  // is opened: Back would lead to it otherwise.
  const go = useWaysOut(opened.spaceId, openOwnProfile);
  const leave = (way?: WayOut) => {
    leaving.current = way !== undefined;
    navigateAfterModalHistory(() => {
      close();
      if (way) go(way);
    });
  };
  const card = (
    <ProfileRoomProvider value={opened.roomId}>
      <PersonCard
        key={`${opened.who?.account} ${opened.roomId} ${opened.userId}`}
        userId={opened.userId}
        rootRef={frame}
        onLeave={leave}
      />
    </ProfileRoomProvider>
  );
  if (!sheet) {
    return (
      <BesideCard opened={opened} frame={frame} leaving={leaving} onClose={close}>
        {card}
      </BesideCard>
    );
  }
  return (
    <Drawer open requestClose={close} scope="person-card" label="Profile" toTheTop>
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
  const [editing, setEditing] = useState(false);
  const closeSettings = () => setEditing(false);
  return (
    <>
      {opened && (
        <DialogErrorBoundary label="Profile" onClose={close} resetKeys={[opened]}>
          <OpenedCard opened={opened} openOwnProfile={() => setEditing(true)} />
        </DialogErrorBoundary>
      )}
      {editing && (
        <SettingsModal requestClose={closeSettings}>
          <Settings initialPage={SettingsPages.AccountPage} requestClose={closeSettings} />
        </SettingsModal>
      )}
    </>
  );
}
