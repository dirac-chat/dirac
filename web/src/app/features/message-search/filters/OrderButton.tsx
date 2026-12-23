import React, { useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Button, Chip, Icon, Icons, Menu, MenuItem, RectCords, Text } from 'folds';
import { PopOut } from '../../../components/popout';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { useMenuInDrawer } from '../../../hooks/usePointerInput';
import { SearchOrderBy, SearchOrderOldest } from '../useMessageSearch';
import * as css from './pick.css';

export type OrderProps = {
  /** Absent for the newest first. */
  order?: string;
  onChange: (order?: string) => void;
  /** Whether a room searched can list its oldest messages first. */
  allowOldest?: boolean;
  /** What an order does over the rooms searched, where that is not plain. */
  rankNote?: string;
  oldestNote?: string;
  /** As high as the button of the filters it stands beside, instead of as a chip. */
  asButton?: boolean;
};

/** Says in which order the results come, and changes it. */
export function OrderButton({
  order,
  onChange,
  allowOldest = false,
  rankNote,
  oldestNote,
  asButton = false,
}: OrderProps) {
  const [anchor, setAnchor] = useState<RectCords>();
  const inDrawer = useMenuInDrawer(anchor);
  const close = () => setAnchor(undefined);
  const newest: { name: string; order?: string; note?: string } = { name: 'Newest' };
  const orders = [
    newest,
    ...(allowOldest ? [{ name: 'Oldest', order: SearchOrderOldest, note: oldestNote }] : []),
    { name: 'Relevance', order: SearchOrderBy.Rank as string, note: rankNote },
  ];
  const now = orders.find((one) => one.order === order) ?? newest;
  const button = {
    'aria-haspopup': 'dialog' as const,
    'aria-expanded': !!anchor,
    onClick: (evt: React.MouseEvent<HTMLButtonElement>) =>
      setAnchor(evt.currentTarget.getBoundingClientRect()),
  };
  return (
    <PopOut
      anchor={anchor}
      align="End"
      position="Bottom"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: close,
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
          }}
        >
          <Menu
            variant="Surface"
            role="dialog"
            aria-label="Sort by"
            className={inDrawer ? undefined : css.OrderMenu}
          >
            <div className={css.OrderHead}>
              <Text as="h2" size="L400">
                Sort by
              </Text>
            </div>
            <div className={css.OrderChoices}>
              {orders.map((one) => (
                <React.Fragment key={one.name}>
                  <MenuItem
                    size="300"
                    radii="300"
                    variant="Surface"
                    aria-pressed={one === now}
                    onClick={() => {
                      onChange(one.order);
                      close();
                    }}
                  >
                    <Text size="T300">{one.name}</Text>
                  </MenuItem>
                  {one.note && (
                    <Text size="T200" priority="300" className={css.OrderNote}>
                      {one.note}
                    </Text>
                  )}
                </React.Fragment>
              ))}
            </div>
          </Menu>
        </FocusTrap>
      }
    >
      {asButton ? (
        <Button
          {...button}
          size="300"
          radii="300"
          variant="Secondary"
          fill="Soft"
          aria-pressed={!!anchor}
          before={<Icon size="100" src={Icons.Sort} />}
        >
          <Text size="B300">{now.name}</Text>
        </Button>
      ) : (
        <Chip
          {...button}
          variant="SurfaceVariant"
          radii="Pill"
          after={<Icon size="100" src={Icons.Sort} />}
        >
          <Text size="T200">{now.name}</Text>
        </Chip>
      )}
    </PopOut>
  );
}
