import React, { ReactNode, useState } from 'react';
import { Icons } from 'folds';
import { useOwnPermissions, useRoomDetails, useRoomsDetails } from '../../hooks/useRoomDetails';
import { MeantPresses } from '../../hooks/useMeantPress';
import { InvitePeople } from '../invite-people';
import { LeavePrompt } from '../../components/leave-prompt';
import type { Doing } from '../preferences/useAct';
import { useOpenSettings } from '../preferences/useSettingsPlace';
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

/**
 * What the menu offers, which can come or go while it is open: what the account may do is read
 * late. `offered` names the rest of it.
 */
function Choices({
  roomId,
  joined,
  offered,
  children,
}: {
  roomId: string;
  joined: boolean;
  offered: string;
  children: (mayInvite: boolean) => ReactNode;
}) {
  const details = useRoomsDetails(joined ? [roomId] : []).get(roomId);
  const mayInvite = useOwnPermissions(details).action('invite');
  return <MeantPresses offered={`${offered} ${mayInvite}`}>{children(mayInvite)}</MeantPresses>;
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
  const openSettings = useOpenSettings();
  const [near, setNear] = useState(false);
  const [prompt, setPrompt] = useState<Prompt>();
  const joined = standing === 'joined';
  const closePrompt = () => setPrompt(undefined);
  if (!joined && !mayList) return null;

  return (
    <>
      {near && joined && <Prepare roomId={roomId} />}
      <OptionsButton
        className={css.MenuButton}
        label={`Options for ${name}`}
        busy={doing.busy}
        onNear={() => setNear(true)}
      >
        {(then) => (
          <Choices
            roomId={roomId}
            joined={joined}
            offered={JSON.stringify([joined, mayList, !!sidebar])}
          >
            {(mayInvite) => (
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
                  {joined && mayInvite && (
                    <Option icon={Icons.UserPlus} onClick={then(() => setPrompt('invite'))}>
                      Invite people
                    </Option>
                  )}
                  {joined && (
                    <Option
                      icon={Icons.Setting}
                      onClick={then(() => openSettings({ room: roomId }))}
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
                        {suggested ? 'Stop suggesting' : `Suggest ${space ? 'space' : 'room'}`}
                      </Option>
                      <Option
                        acts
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
            )}
          </Choices>
        )}
      </OptionsButton>
      {prompt === 'invite' && <InvitePeople roomId={roomId} requestClose={closePrompt} />}
      {prompt === 'leave' && (
        <LeavePrompt roomId={roomId} onDone={closePrompt} onCancel={closePrompt} />
      )}
    </>
  );
}
