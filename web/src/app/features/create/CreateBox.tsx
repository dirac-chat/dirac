import React, { ReactNode, useCallback, useEffect, useState } from 'react';
import { useAtom } from 'jotai';
import { useLocation } from 'react-router-dom';
import { Overlay, OverlayBackdrop } from 'folds';
import { useAccount } from '../../../backend/hooks';
import { DialogTrap } from '../../components/DialogTrap';
import { FullScreenView } from '../../components/FullScreenView';
import { OverlayCenter } from '../../components/OverlayCenter';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { navigateAfterModalHistory, useModalHistoryClose } from '../../hooks/useModalHistoryClose';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useRoomSummary } from '../../hooks/useRooms';
import { CreateBoxRequest, createBoxAtom } from '../../state/createBox';
import { stopPropagation } from '../../utils/keyboard';
import { CreateForm } from './CreateForm';
import { Draft, newDraft } from './draft';
import { takeEscape } from './heldEscape';
import { useCreating } from './useCreating';
import { useNewPicture } from './useNewPicture';
import * as css from './create.css';

const SCOPE = 'create-box';

/** Whether an Escape is for the box, not for the field it was pressed in. */
const escapeCloses = (evt: KeyboardEvent): boolean => !takeEscape(evt) && stopPropagation(evt);

/** The box over the page; what is beside it is out of reach, and does not close it. */
function Window({
  label,
  onClose,
  children,
}: {
  label: string;
  onClose: () => void;
  children: ReactNode;
}) {
  useModalHistoryClose(SCOPE, onClose);
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <DialogTrap
          focusTrapOptions={{
            clickOutsideDeactivates: false,
            // Closing is the box's own to do: it also goes away when a window
            // made narrow shows it as a page.
            escapeDeactivates: (evt) => {
              if (escapeCloses(evt)) onClose();
              return false;
            },
          }}
        >
          <div className={css.Frame} role="dialog" aria-modal aria-label={label}>
            {children}
          </div>
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}

function Creating({ request, onClose }: { request: CreateBoxRequest; onClose: () => void }) {
  const { kind, spaceId, voice } = request;
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const space = useRoomSummary(spaceId ?? '');
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const [draft, setDraft] = useState(() => newDraft(kind, !!spaceId, voice));
  const [more, setMore] = useState(false);
  const picture = useNewPicture();

  // Someone who goes elsewhere meanwhile, by a notification or an address,
  // sees that place and not the box over it.
  const { pathname } = useLocation();
  const [under] = useState(pathname);
  const elsewhere = pathname !== under;
  useEffect(() => {
    if (elsewhere) onClose();
  }, [elsewhere, onClose]);

  const creating = useCreating(spaceId, (roomId, asked) => {
    if (spaceId && !asked) {
      onClose();
      return;
    }
    navigateAfterModalHistory(() => {
      onClose();
      if (kind === 'space') navigateSpace(roomId);
      else navigateRoom(roomId);
    });
  });
  const { clear } = creating;
  const onChange = useCallback(
    (change: Partial<Draft>) => {
      setDraft((now) => ({ ...now, ...change }));
      clear();
    },
    [clear]
  );

  const form = (
    <CreateForm
      draft={draft}
      onChange={onChange}
      space={spaceId && (space?.name ?? 'this space')}
      picture={picture}
      creating={creating}
      more={more}
      onMore={setMore}
      phone={phone}
      onClose={onClose}
    />
  );
  const label = kind === 'space' ? 'Create a space' : 'Create a room';
  if (!phone) {
    return (
      <Window label={label} onClose={onClose}>
        {form}
      </Window>
    );
  }
  return (
    <FullScreenView
      label={label}
      scope={SCOPE}
      requestClose={onClose}
      variant="Surface"
      escapeCloses={escapeCloses}
    >
      {form}
    </FullScreenView>
  );
}

/** The box "Create a room" or "Create a space", once something asks for it. */
export function CreateBox() {
  const [request, setRequest] = useAtom(createBoxAtom);
  const close = useCallback(() => setRequest(undefined), [setRequest]);
  const account = useAccount();
  if (!request || (request.account ?? account) !== account) return null;
  // Asked for something else, it begins anew.
  const key = `${request.kind} ${request.spaceId ?? ''}`;
  return <Creating key={key} request={request} onClose={close} />;
}
