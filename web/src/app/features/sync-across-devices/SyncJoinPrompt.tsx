import React, { useCallback } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';

import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import { SyncJoinPromptContent } from '../../components/SyncJoinPromptContent';
import {
  syncJoinPromptDismissedAtom,
  syncJoinPromptEntryAtom,
} from '../../state/syncAcrossDevices';
import { usePromptTurn } from '../../state/surfacesAbove';

/**
 * The startup join prompt, raised when a feature's account data mirror lands on
 * `pending-join`: the switch is on, but this device has never reconciled with
 * the account and the two sides disagree, so the user has to say which one
 * wins before anything moves.
 *
 * Mounted client-level, next to `MediaAutoLoadPrompt`, and part of the same
 * first-run chain: it yields while the media auto-load question is up, and the
 * encrypted link-preview prompt yields to it, so two sheets never mount in one
 * commit. Only one feature is asked at a time — `syncJoinPromptEntryAtom` picks
 * the highest-priority one.
 *
 * Dismissing defers the question to the next launch; the device stays
 * `pending-join`, i.e. effectively unsynced, until it is answered.
 */
export function SyncJoinPrompt() {
  const entry = useAtomValue(syncJoinPromptEntryAtom);
  const setDismissed = useSetAtom(syncJoinPromptDismissedAtom);
  const feature = entry?.feature;
  const turn = usePromptTurn(entry !== undefined);

  const dismiss = useCallback(() => {
    if (!feature) return;
    setDismissed((dismissed) =>
      dismissed.includes(feature) ? dismissed : [...dismissed, feature]
    );
  }, [feature, setDismissed]);

  if (!entry || !turn) return null;

  return (
    <DrawerOrModal
      open
      requestClose={dismiss}
      scope={`sync-join-prompt-${entry.feature}`}
      modalSize="400"
      modalFlexHeight
    >
      <SyncJoinPromptContent
        // The next question is not done with the answer to this one.
        key={entry.feature}
        controller={entry.controller}
        copy={entry.copy}
        lead={entry.copy.joinLead}
        onDone={dismiss}
      />
    </DrawerOrModal>
  );
}
