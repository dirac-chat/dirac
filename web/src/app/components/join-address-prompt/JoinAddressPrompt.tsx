import React, { ChangeEvent, FormEvent, ReactNode, useId, useRef, useState } from 'react';
import {
  Box,
  Button,
  Dialog,
  Header,
  Icon,
  IconButton,
  Icons,
  Input,
  Overlay,
  OverlayBackdrop,
  Scroll,
  Text,
  color,
} from 'folds';
import { navigateAfterModalHistory, useModalHistoryClose } from '../../hooks/useModalHistoryClose';
import { ScreenSize, isPhoneTouchScreen, useScreenSizeContext } from '../../hooks/useScreenSize';
import { stopPropagation } from '../../utils/keyboard';
import { Announced } from '../Announced';
import { DialogTrap } from '../DialogTrap';
import { DialogErrorBoundary } from '../error-boundary';
import { FullScreenView } from '../FullScreenView';
import { OverlayCenter } from '../OverlayCenter';
import { PageHeader } from '../page';
import { roomOfAddress } from './roomOfAddress';
import * as css from './joinAddress.css';

const TITLE = 'Join with Address';
const SCOPE = 'join-address';
const EXAMPLES = [
  '#community:server',
  'https://matrix.to/#/#community:server',
  'https://matrix.to/#/!xYzAj?via=server',
];

type JoinAddressPromptProps = {
  onOpen: (roomIdOrAlias: string, via?: string[], eventId?: string) => void;
  onCancel: () => void;
};

type FrameProps = { onClose: () => void; children: ReactNode };

/** On a phone: the whole screen. */
function AddressPage({ onClose, children }: FrameProps) {
  return (
    <FullScreenView label={TITLE} scope={SCOPE} requestClose={onClose}>
      <PageHeader outlined={false}>
        <Box grow="Yes">
          <Text size="H3" truncate>
            {TITLE}
          </Text>
        </Box>
        <IconButton type="button" variant="Surface" aria-label="Close" onClick={onClose}>
          <Icon src={Icons.Cross} />
        </IconButton>
      </PageHeader>
      <div className={css.Under}>
        <Scroll size="300" hideTrack>
          {children}
        </Scroll>
      </div>
    </FullScreenView>
  );
}

/** In a window and on a tablet, whose Back closes it too. */
function AddressBox({ onClose, children }: FrameProps) {
  const titleId = useId();
  // The trap keeps the options it is made with.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useModalHistoryClose(SCOPE, onClose);
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <DialogTrap
          focusTrapOptions={{
            // Closing is the box's own to do: it also goes away when a window
            // made narrow shows it as a page.
            clickOutsideDeactivates: () => {
              closeRef.current();
              return false;
            },
            escapeDeactivates: (evt) => {
              if (stopPropagation(evt)) closeRef.current();
              return false;
            },
          }}
        >
          <Dialog variant="Surface" role="dialog" aria-modal aria-labelledby={titleId}>
            <Header className={css.Head} variant="Surface" size="500">
              <Box grow="Yes">
                <Text as="h2" id={titleId} size="H4">
                  {TITLE}
                </Text>
              </Box>
              <IconButton type="button" size="300" radii="300" aria-label="Close" onClick={onClose}>
                <Icon src={Icons.Cross} />
              </IconButton>
            </Header>
            {children}
          </Dialog>
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}

/** Asks for the address of a room or a space, or a link to one, and hands on where it leads. */
export function JoinAddressPrompt({ onOpen, onCancel }: JoinAddressPromptProps) {
  const fieldId = useId();
  const problemId = useId();
  const [refused, setRefused] = useState(false);
  // It stays as a window made narrow turns the box into a page.
  const typedRef = useRef('');
  const narrow = useScreenSizeContext() === ScreenSize.Mobile;
  const phone = narrow || isPhoneTouchScreen();
  const Frame = phone ? AddressPage : AddressBox;

  const open = (evt: FormEvent<HTMLFormElement>) => {
    evt.preventDefault();
    const typed = String(new FormData(evt.currentTarget).get('addressInput') ?? '');
    if (typed.trim() === '') return;
    const room = roomOfAddress(typed);
    setRefused(!room);
    if (!room) return;
    // On a phone the page has a step of its own in the history: with the room
    // on top of it, Back would lead to an empty box.
    navigateAfterModalHistory(() => onOpen(room.roomIdOrAlias, room.via, room.eventId));
  };

  return (
    <DialogErrorBoundary label={TITLE} onClose={onCancel}>
      <Frame onClose={onCancel}>
        <form className={phone ? css.PageBody : css.Body} onSubmit={open}>
          <Box direction="Column" gap="200">
            <Text size="T300" priority="400">
              Enter a room or space address, a room ID or a Matrix link.
            </Text>
            <ul className={css.Examples}>
              {EXAMPLES.map((example) => (
                <Text key={example} as="li" size="T200" priority="300" className={css.Example}>
                  {example}
                </Text>
              ))}
            </ul>
          </Box>
          <Box direction="Column" gap="100">
            <Text as="label" htmlFor={fieldId} size="L400">
              Address
            </Text>
            <Input
              id={fieldId}
              name="addressInput"
              size="500"
              variant="Background"
              placeholder={EXAMPLES[0]}
              autoCapitalize="off"
              autoComplete="off"
              spellCheck={false}
              required
              defaultValue={typedRef.current}
              onChange={(evt: ChangeEvent<HTMLInputElement>) => {
                typedRef.current = evt.target.value;
              }}
              // On a tablet too, where a dialog leaves its fields alone.
              autoFocus={!phone}
              aria-invalid={refused || undefined}
              aria-describedby={refused ? problemId : undefined}
            />
            <Announced>
              {refused && (
                <Text id={problemId} size="T200" style={{ color: color.Critical.Main }}>
                  <b>Invalid Address</b>
                </Text>
              )}
            </Announced>
          </Box>
          <Button type="submit" variant="Primary">
            <Text size="B400">Open</Text>
          </Button>
        </form>
      </Frame>
    </DialogErrorBoundary>
  );
}
