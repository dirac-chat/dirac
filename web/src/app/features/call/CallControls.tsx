import React, { MouseEventHandler, useState } from 'react';
import { Box, Icon, Icons, Line, Menu, MenuItem, RectCords, Text, config } from 'folds';
import { FocusTrap } from 'focus-trap-react';
import { useAtom } from 'jotai';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../components/drawer/focusTrap';
import { PopOut } from '../../components/popout';
import { useCallError, useCallState } from '../../hooks/useCallEmbed';
import type { CallEmbed } from '../../plugins/call';
import { callChatAtom } from '../../state/callEmbed';
import { stopPropagation } from '../../utils/keyboard';
import { CallIconButton, EndButton, PictureButtons, SoundButtons } from './callButtons';
import * as css from './call.css';

/** Opens or closes the messages of the call's room beside the call. */
export function CallChatButton() {
  const [chat, setChat] = useAtom(callChatAtom);
  return (
    <CallIconButton
      label={chat ? 'Close Chat' : 'Open Chat'}
      icon={Icons.Message}
      filled={chat}
      onClick={() => setChat(!chat)}
    />
  );
}

/** What else Element Call can do. */
function CallOptions({ callEmbed, disabled }: { callEmbed: CallEmbed; disabled: boolean }) {
  const { control } = callEmbed;
  const [anchor, setAnchor] = useState<RectCords>();
  const close = () => setAnchor(undefined);
  const open: MouseEventHandler<HTMLButtonElement> = (evt) =>
    setAnchor(evt.currentTarget.getBoundingClientRect());
  const item = (name: string, icon: (typeof Icons)[keyof typeof Icons], act: () => void) => (
    <MenuItem
      type="button"
      size="300"
      radii="300"
      before={<Icon size="100" src={icon} />}
      onClick={() => {
        close();
        act();
      }}
    >
      <Text as="span" size="B300" truncate>
        {name}
      </Text>
    </MenuItem>
  );
  // Looked up as the menu opens: Element Call may have changed it by itself.
  const spotlight = anchor !== undefined && control.layout === 'spotlight';

  return (
    <PopOut
      anchor={anchor}
      position="Top"
      align="Center"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: close,
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
            isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu>
            <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
              {spotlight
                ? item('Grid View', Icons.BlockCode, () => control.setLayout('grid'))
                : item('Spotlight View', Icons.User, () => control.setLayout('spotlight'))}
              {item('Reactions', Icons.Smile, () => control.openReactions())}
              {item('Settings', Icons.Setting, () => control.openSettings())}
            </Box>
          </Menu>
        </FocusTrap>
      }
    >
      <CallIconButton
        label="Call options"
        icon={Icons.VerticalDots}
        filled={anchor !== undefined}
        disabled={disabled}
        onClick={open}
      />
    </PopOut>
  );
}

/** The strip of buttons under the screen of a running call. */
export function CallControls({ callEmbed }: { callEmbed: CallEmbed }) {
  const joined = useCallState(callEmbed, (embed) => embed.joined);
  const error = useCallError(callEmbed);
  const disabled = !joined || error !== undefined;
  const line = () => (
    <Line variant="SurfaceVariant" size="300" direction="Vertical" className={css.StripLine} />
  );

  return (
    <div className={css.Strip}>
      <Box shrink="No" alignItems="Center" gap="300">
        <SoundButtons callEmbed={callEmbed} disabled={disabled} />
        {line()}
        <PictureButtons callEmbed={callEmbed} disabled={disabled} />
      </Box>
      <Box shrink="No" alignItems="Center" gap="300">
        <CallChatButton />
        <CallOptions callEmbed={callEmbed} disabled={disabled} />
        <EndButton callEmbed={callEmbed} />
      </Box>
    </div>
  );
}
