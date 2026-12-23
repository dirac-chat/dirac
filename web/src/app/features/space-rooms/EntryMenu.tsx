import React, { useState } from 'react';
import { Icons } from 'folds';
import { useOwnPermissions, useRoomDetails } from '../../hooks/useRoomDetails';
import { useOpenRoomSettings } from '../../state/hooks/roomSettings';
import { useOpenSpaceSettings } from '../../state/hooks/spaceSettings';
import { InviteUserPrompt } from '../../components/invite-user-prompt';
import { LeaveRoomPrompt } from '../../components/leave-room-prompt';
import { LeaveSpacePrompt } from '../../components/leave-space-prompt';
import type { Doing } from '../preferences/useAct';
import { Option, OptionGroup, OptionLine, OptionsButton } from './Options';
import { usePageActs } from './pageActs';
import type { Entry } from './view';
import * as css from './page.css';

type Prompt = 'invite' | 'leave';

/** Loads what the menu goes by, before it is opened. */
function Prepare({ roomId }: { roomId: string }) {
  useRoomDetails(roomId);
  return null;
}

function InviteOption({ roomId, onClick }: { roomId: string; onClick: () => void }) {
  const permissions = useOwnPermissions(useRoomDetails(roomId));
  if (!permissions.action('invite')) return null;
  return (
    <Option icon={Icons.UserPlus} onClick={onClick}>
      Invite people
    </Option>
  );
}

/** What can be done with a room or a space on the page, besides opening it. */
export function EntryMenu({
  entry,
  space,
  mayList,
  doing,
  sidebar,
}: {
  entry: Entry;
  /** Whether it is a space. */
  space?: boolean;
  /** Whether the account may change what the space above it lists. */
  mayList: boolean;
  doing: Doing;
  sidebar?: { has: boolean; put: (inside: boolean) => Promise<void> };
}) {
  const { roomId, parentId, name, standing, suggested } = entry;
  const acts = usePageActs();
  const openRoomSettings = useOpenRoomSettings();
  const openSpaceSettings = useOpenSpaceSettings();
  const [near, setNear] = useState(false);
  const [prompt, setPrompt] = useState<Prompt>();
  const joined = standing === 'joined';
  const closePrompt = () => setPrompt(undefined);
  if (!joined && !mayList) return null;
  const LeavePrompt = space ? LeaveSpacePrompt : LeaveRoomPrompt;

  return (
    <>
      {near && joined && <Prepare roomId={roomId} />}
      <OptionsButton
        className={css.MenuButton}
        label={`Options for ${name}`}
        busy={doing.busy}
        onNear={() => setNear(true)}
      >
        {(close) => {
          const then = (act: () => void) => () => {
            close();
            act();
          };
          return (
            <>
              <OptionGroup>
                {joined && sidebar && (
                  <Option
                    icon={sidebar.has ? Icons.Minus : Icons.Plus}
                    onClick={then(() => doing.run(() => sidebar.put(!sidebar.has)))}
                  >
                    {sidebar.has ? 'Remove from sidebar' : 'Add to sidebar'}
                  </Option>
                )}
                {joined && (
                  <InviteOption roomId={roomId} onClick={then(() => setPrompt('invite'))} />
                )}
                {joined && (
                  <Option
                    icon={Icons.Setting}
                    onClick={then(() =>
                      (space ? openSpaceSettings : openRoomSettings)(roomId, acts.spaceId)
                    )}
                  >
                    {space ? 'Space settings' : 'Room settings'}
                  </Option>
                )}
                {mayList && (
                  <>
                    <Option
                      icon={Icons.Flag}
                      onClick={then(() =>
                        doing.run(() => acts.suggest(parentId, roomId, !suggested))
                      )}
                    >
                      {suggested ? 'Not suggested' : 'Make suggested'}
                    </Option>
                    <Option
                      critical
                      icon={Icons.Cross}
                      onClick={then(() => doing.run(() => acts.remove(parentId, roomId)))}
                    >
                      Remove from {acts.nameOf(parentId)}
                    </Option>
                  </>
                )}
              </OptionGroup>
              {joined && (
                <>
                  <OptionLine />
                  <OptionGroup>
                    <Option
                      critical
                      icon={Icons.ArrowGoLeft}
                      onClick={then(() => setPrompt('leave'))}
                    >
                      {space ? 'Leave space' : 'Leave room'}
                    </Option>
                  </OptionGroup>
                </>
              )}
            </>
          );
        }}
      </OptionsButton>
      {prompt === 'invite' && <InviteUserPrompt roomId={roomId} requestClose={closePrompt} />}
      {prompt === 'leave' && (
        <LeavePrompt roomId={roomId} onDone={closePrompt} onCancel={closePrompt} />
      )}
    </>
  );
}
