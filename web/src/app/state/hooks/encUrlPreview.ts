import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { useAccount } from '../../../backend/hooks';
import {
  EncUrlPreviewAnswer,
  dismissEncUrlPreviewPrompt,
  encUrlPreviewPromptDismissed,
  linkPreviewsShown,
  subscribeEncUrlPreview,
} from '../encUrlPreview';
import { useSetting, useSettingInfo } from '../preferences';

/** The current account's answer about link previews in encrypted rooms. */
export const useEncUrlPreview = (): [EncUrlPreviewAnswer, (show: boolean) => void] => {
  const [show, choose] = useSetting('encryptedPreviews');
  const { chosen: decided } = useSettingInfo('encryptedPreviews');
  return [useMemo(() => ({ decided, show }), [decided, show]), choose];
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
  const [urlPreview] = useSetting('linkPreviews');
  const [{ show }] = useEncUrlPreview();
  return linkPreviewsShown(room, urlPreview, show);
};
