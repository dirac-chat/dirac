import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { useAccount } from '../../../backend/hooks';
import {
  EncUrlPreviewAnswer,
  chooseEncUrlPreview,
  dismissEncUrlPreviewPrompt,
  encUrlPreviewPromptDismissed,
  encUrlPreviewSnapshot,
  linkPreviewsShown,
  parseEncUrlPreview,
  subscribeEncUrlPreview,
} from '../encUrlPreview';
import { settingsAtom } from '../settings';
import { useSetting } from './settings';

/**
 * The current account's answer about link previews in encrypted rooms, read
 * from the storage at every render.
 */
export const useEncUrlPreview = (): [EncUrlPreviewAnswer, (show: boolean) => void] => {
  const account = useAccount();
  const snapshot = useCallback(() => encUrlPreviewSnapshot(account), [account]);
  const stored = useSyncExternalStore(subscribeEncUrlPreview, snapshot, snapshot);
  const answer = useMemo(() => parseEncUrlPreview(stored), [stored]);
  const choose = useCallback((show: boolean) => chooseEncUrlPreview(account, show), [account]);
  return [answer, choose];
};

/** Whether the current account sent the question away unanswered in this tab. */
export const useEncUrlPreviewPromptDismissed = (): [boolean, () => void] => {
  const account = useAccount();
  const snapshot = useCallback(() => encUrlPreviewPromptDismissed(account), [account]);
  const dismissed = useSyncExternalStore(subscribeEncUrlPreview, snapshot, snapshot);
  const dismiss = useCallback(() => dismissEncUrlPreviewPrompt(account), [account]);
  return [dismissed, dismiss];
};

/** Whether links in the room's messages get previews for the current account. */
export const useLinkPreviews = (
  room: { encrypted: boolean; encryptionKnown: boolean } | undefined
): boolean => {
  const [urlPreview] = useSetting(settingsAtom, 'urlPreview');
  const [{ show }] = useEncUrlPreview();
  return linkPreviewsShown(room, urlPreview, show);
};
