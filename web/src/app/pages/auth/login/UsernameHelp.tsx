import React, { useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Header, Icon, IconButton, Icons, Menu, RectCords, Text, config } from 'folds';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { PopOut } from '../../../components/popout';
import { stopPropagation } from '../../../utils/keyboard';
import * as css from '../styles.css';

/** Says in which forms a username is taken at `server`. */
export function UsernameHelp({ server }: { server: string }) {
  const [anchor, setAnchor] = useState<RectCords>();
  const forms = [
    ['Username', 'user123'],
    ['Matrix ID', `@user123:${server}`],
    ['Email', `user123@${server}`],
  ];
  return (
    <PopOut
      anchor={anchor}
      position="Top"
      align="End"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: () => setAnchor(undefined),
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu variant="Surface">
            <Header size="300" style={{ padding: `0 ${config.space.S200}` }}>
              <Text size="L400">Hint</Text>
            </Header>
            {/* The trap needs something in it that can have the focus. */}
            {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex */}
            <div className={css.HintLines} tabIndex={0}>
              {forms.map(([form, example]) => (
                <Text key={form} size="T300">
                  <Text as="span" size="Inherit" priority="300">{`${form}:`}</Text> {example}
                </Text>
              ))}
            </div>
          </Menu>
        </FocusTrap>
      }
    >
      <IconButton
        type="button"
        variant="Background"
        size="300"
        radii="300"
        aria-label="Username help"
        aria-pressed={!!anchor}
        onClick={(evt) => setAnchor(evt.currentTarget.getBoundingClientRect())}
      >
        <Icon size="100" src={Icons.Info} style={{ opacity: config.opacity.P300 }} />
      </IconButton>
    </PopOut>
  );
}
