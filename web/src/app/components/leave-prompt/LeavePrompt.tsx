import React, { useId, useRef } from 'react';
import { Dialog, Text } from 'folds';
import classNames from 'classnames';
import { useCommand } from '../../../backend/hooks';
import { JoinRule } from '../../../types/matrix/room';
import { Act } from '../act';
import { Announced } from '../Announced';
import { useAct } from '../../features/preferences/useAct';
import * as problemCss from '../../features/preferences/controls.css';
import { Reach } from '../../features/space-rooms/page.css';
import { useRoomSummary } from '../../hooks/useRooms';
import { MeantPresses } from '../../hooks/useMeantPress';
import { useFrameAsOpened } from '../../hooks/useFrameAsOpened';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { mobileOrTablet } from '../../utils/user-agent';
import { DrawerOrModal } from '../drawer/DrawerOrModal';
import * as css from './LeavePrompt.css';
import { nameInWords } from '../../utils/nameInWords';

/** Asks before a room or a space is left; leaving a space leaves the rooms in it alone. */
export function LeavePrompt({
  roomId,
  onDone,
  onCancel,
}: {
  roomId: string;
  onDone: () => void;
  onCancel: () => void;
}) {
  const id = useId();
  const command = useCommand();
  const room = useRoomSummary(roomId);
  // Once it is left the list no longer has it: the question keeps its words.
  const known = useRef(room);
  if (room) known.current = room;
  const { name, joinRule, isSpace } = known.current ?? {};
  const leaving = useAct();
  const sheet = useFrameAsOpened(useScreenSizeContext() === ScreenSize.Mobile || mobileOrTablet());
  const what = isSpace ? 'this space' : 'this room';
  const title = `Leave ${name === undefined ? what : nameInWords(name)}?`;

  const leave = async () => {
    if (await leaving.run(() => command('room.leave', { roomId }))) onDone();
  };
  const content = (
    <div className={css.Body} data-testid="leave-prompt">
      {/* A sheet says its name itself. */}
      <Text as="h2" id={id} size="H4" className={css.Title} aria-hidden={sheet}>
        {title}
      </Text>
      {joinRule === JoinRule.Invite && (
        <Text size="T300">You need a new invitation to come back.</Text>
      )}
      <Announced>
        {leaving.problem && (
          <Text size="T200" className={problemCss.Problem}>
            {leaving.problem}
          </Text>
        )}
      </Announced>
      <div className={classNames(css.Acts, Reach)} data-wide={sheet}>
        <Act onClick={onCancel}>Cancel</Act>
        <MeantPresses opens>
          <Act tone="Critical" busy={leaving.busy} onClick={leave}>
            Leave
          </Act>
        </MeantPresses>
      </div>
    </div>
  );
  return (
    <DrawerOrModal
      open
      desktopContent
      scope="leave"
      label={title}
      requestClose={onCancel}
      // Neither button: Enter pressed twice by mistake leaves nothing.
      startAtFrame
    >
      {sheet ? (
        content
      ) : (
        <Dialog
          className={css.Frame}
          variant="Surface"
          role="dialog"
          aria-modal
          aria-labelledby={id}
        >
          {content}
        </Dialog>
      )}
    </DrawerOrModal>
  );
}
