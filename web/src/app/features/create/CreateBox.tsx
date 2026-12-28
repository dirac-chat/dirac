import React, { useCallback, useEffect, useState } from 'react';
import { useAtom } from 'jotai';
import { useLocation } from 'react-router-dom';
import { useAccount } from '../../../backend/hooks';
import { FullScreenView } from '../../components/FullScreenView';
import { useFrameAsOpened } from '../../hooks/useFrameAsOpened';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { navigateAfterModalHistory } from '../../hooks/useModalHistoryClose';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useRoomSummary } from '../../hooks/useRooms';
import { safeDecode } from '../../state/accountSwitch';
import { CreateBoxRequest, createBoxAtom } from '../../state/createBox';
import { BoxWindow } from './BoxWindow';
import { CreateForm } from './CreateForm';
import { Draft, newDraft } from './draft';
import { escapeCloses } from './heldEscape';
import { useCreating } from './useCreating';
import { useNewPicture } from './useNewPicture';

const SCOPE = 'create-box';
const LOBBY = 'lobby/';

/**
 * The page an address shows. A phone has a space's rooms at the space's own
 * address, a wider window leads on from there to its lobby: as the window
 * grows, nobody goes elsewhere.
 */
const pageOf = (pathname: string) => {
  // Addresses come encoded or not, with the slash at their end or without.
  const whole = `${safeDecode(pathname).replace(/\/+$/, '')}/`;
  return whole.endsWith(`/${LOBBY}`) ? whole.slice(0, -LOBBY.length) : whole;
};

function Creating({ request, onClose }: { request: CreateBoxRequest; onClose: () => void }) {
  const { kind, spaceId, voice } = request;
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const asPage = useFrameAsOpened(phone);
  const space = useRoomSummary(spaceId ?? '');
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const [draft, setDraft] = useState(() => newDraft(kind, !!spaceId, voice));
  const [more, setMore] = useState(false);
  const picture = useNewPicture();

  // Someone who goes elsewhere meanwhile, by a notification or an address,
  // sees that place and not the box over it.
  const here = pageOf(useLocation().pathname);
  const [under] = useState(here);
  const elsewhere = here !== under;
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
  if (!asPage) {
    return (
      <>
        <BoxWindow label={label} scope={SCOPE} onClose={onClose}>
          {form}
        </BoxWindow>
        {picture.box}
      </>
    );
  }
  return (
    <>
      <FullScreenView
        label={label}
        scope={SCOPE}
        requestClose={onClose}
        variant="Surface"
        escapeCloses={escapeCloses}
        boxed="400"
        fits
      >
        {form}
      </FullScreenView>
      {picture.box}
    </>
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
