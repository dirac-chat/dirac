import React, { useCallback, useEffect, useRef } from 'react';
import { notifier } from '../../host/ways';
import LogoSVG from '../../../../public/res/svg/dirac.svg';
import LogoUnreadSVG from '../../../../public/res/svg/dirac-unread.svg';
import LogoHighlightSVG from '../../../../public/res/svg/dirac-highlight.svg';
import { setFavicon } from '../../utils/dom';
import { setUnreadBadge } from '../../utils/desktop';
import { AccountProvider, useAccount, useStreamItems } from '../../../backend/hooks';
import { AccountSummary } from '../../../backend/protocol.gen';
import { accountOpening, showableAccount } from '../../state/backend';
import { isSpaceRoom, roomUnread } from '../../state/rooms';
import { useQuietHere } from '../../state/hooks/notifiesHere';

type Mark = { hasUnread: boolean; ping: number };

const apply = ({ hasUnread, ping }: Mark) => {
  // Browser tab: red dot for pings, neutral dot for any other unread, plain
  // logo when caught up.
  if (ping > 0) setFavicon(LogoHighlightSVG, 'highlight');
  else if (hasUnread) setFavicon(LogoUnreadSVG, 'unread');
  else setFavicon(LogoSVG);
  // Desktop shell: the same on the taskbar, the dock or the tray.
  setUnreadBadge(hasUnread, ping);
};

/** Tells what the rooms of one account add to the mark. */
function AccountMark({ onMark }: { onMark: (account: string, mark?: Mark) => void }) {
  const account = useAccount();
  const rooms = useStreamItems('rooms', {}, account);
  let hasUnread = false;
  let ping = 0;
  rooms.forEach((room) => {
    if (isSpaceRoom(room)) return;
    // Nothing for a muted room; one set to ignore its messages shows them in
    // its own row only. A room without a count can still be unread.
    const unread = roomUnread(room);
    if (!unread || unread.local) return;
    hasUnread = true;
    ping += unread.highlight;
  });

  useEffect(() => onMark(account, { hasUnread, ping }), [onMark, account, hasUnread, ping]);
  useEffect(() => () => onMark(account), [onMark, account]);
  return null;
}

/**
 * The unread mark on the tab and the taskbar: of the account on the screen,
 * and of the others, except those that are to stay quiet on this device.
 */
export function UnreadMark({
  accounts,
  shown,
}: {
  accounts: readonly AccountSummary[];
  shown?: string;
}) {
  const quiet = useQuietHere();
  const marksRef = useRef(new Map<string, Mark>());
  const appliedRef = useRef<Mark>(undefined);

  const onMark = useCallback((account: string, mark?: Mark) => {
    if (mark) marksRef.current.set(account, mark);
    else marksRef.current.delete(account);
    const all = Array.from(marksRef.current.values());
    const sum = {
      hasUnread: all.some(({ hasUnread }) => hasUnread),
      ping: all.reduce((pings, { ping }) => pings + ping, 0),
    };
    const applied = appliedRef.current;
    if (applied?.hasUnread === sum.hasUnread && applied.ping === sum.ping) return;
    appliedRef.current = sum;
    apply(sum);
  }, []);

  // Android's app has neither a tab nor a taskbar.
  if (notifier() === 'android') return null;
  // The one on the screen counts also while it starts again.
  const counts = (one: AccountSummary) =>
    one.account === shown
      ? ['ready', 'waiting'].includes(accountOpening(one))
      : showableAccount(one) && !quiet.has(one.account);
  return accounts.filter(counts).map(({ account, signIn, slot }) => (
    <AccountProvider key={signIn ?? slot} account={account} signIn={signIn}>
      <AccountMark onMark={onMark} />
    </AccountProvider>
  ));
}
