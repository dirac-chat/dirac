import { getDefaultStore } from 'jotai';
import { forgetAccountMessages } from '../plugins/message-cache';
import type { AppBackend } from './backend';
import { clearRoomInputDrafts } from './room/roomInputDrafts';

/**
 * Forgets what this page kept of an account once it is off this device, also
 * where another tab signed it out: its drafts and the text of its messages.
 */
export const forgetGoneAccounts = ({ accounts }: Pick<AppBackend, 'accounts'>): (() => void) => {
  const listed = () => new Set(accounts.all().map(({ account }) => account));
  let known = listed();
  return accounts.subscribe(() => {
    if (accounts.status !== 'ready') return;
    const now = listed();
    known.forEach((account) => {
      if (now.has(account)) return;
      clearRoomInputDrafts(getDefaultStore(), account);
      forgetAccountMessages(account);
    });
    known = now;
  });
};
