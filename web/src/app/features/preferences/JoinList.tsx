import React, { useState } from 'react';
import { Icon, Icons, Text } from 'folds';
import { SyncJoinPromptContent } from '../../components/SyncJoinPromptContent';
import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import { SyncController } from '../../state/accountDataMirror';
import { SyncPromptCopy } from '../../state/syncAcrossDevices';
import { Act } from './controls';
import { useAct } from './useAct';
import * as css from './rows.css';

/**
 * Said where this device keeps a list of its own that the account's other
 * devices do not have, with the way to have the same one everywhere.
 */
export function JoinList({
  controller,
  copy,
}: {
  controller: SyncController;
  copy: SyncPromptCopy;
}) {
  const [asking, setAsking] = useState(false);
  const joining = useAct();
  if (controller.status === 'synced') return null;
  const join = () => {
    // Where one of the two is empty there is nothing to choose.
    if (controller.needsJoinPrompt()) setAsking(true);
    else joining.run(() => controller.join('remote'));
  };
  return (
    <div className={css.Notice}>
      <Icon src={Icons.Monitor} size="100" />
      <Text size="T300" className={css.NoticeText}>
        {joining.problem ?? 'This device keeps its own list.'}
      </Text>
      <Act busy={joining.busy} disabled={!controller.ready} onClick={join}>
        Same as my others
      </Act>
      {asking && (
        <DrawerOrModal
          open
          requestClose={() => setAsking(false)}
          scope="settings-join-list"
          label={copy.joinTitle}
          modalSize="400"
          modalFlexHeight
        >
          <SyncJoinPromptContent
            controller={controller}
            copy={copy}
            onDone={() => setAsking(false)}
          />
        </DrawerOrModal>
      )}
    </div>
  );
}
