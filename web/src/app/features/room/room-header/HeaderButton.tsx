import React, { ComponentPropsWithoutRef } from 'react';
import { Badge, Icon, IconButton, IconSrc, Text, Tooltip, TooltipProvider } from 'folds';
import * as css from '../RoomViewHeader.css';

/** How many there are, on a button or in a row of the menu. */
export function CountBadge({ count, className }: { count: number; className?: string }) {
  return (
    <Badge className={className} variant="Secondary" size="400" fill="Solid" radii="Pill">
      <Text as="span" size="L400">
        {count}
      </Text>
    </Badge>
  );
}

type HeaderButtonProps = Pick<ComponentPropsWithoutRef<'button'>, 'aria-expanded'> & {
  icon: IconSrc;
  /** Its name, the same whether it is lit or not. */
  label: string;
  /** What a press does, shown on pointing at it. */
  hint: string;
  /** What it opens is open. */
  lit?: boolean;
  onPress: (button: HTMLElement) => void;
  count?: number;
  /** At the end of the header, where the hint has no room to both sides. */
  last?: boolean;
  /** The one of the room's menu, which others look for. */
  opensMenu?: boolean;
};

/** One of the buttons at the end of the room's header. */
export function HeaderButton({
  icon,
  label,
  hint,
  lit,
  onPress,
  count = 0,
  last,
  opensMenu,
  ...rest
}: HeaderButtonProps) {
  return (
    <TooltipProvider
      position="Bottom"
      align={last ? 'End' : 'Center'}
      offset={4}
      tooltip={
        <Tooltip>
          <Text>{hint}</Text>
        </Tooltip>
      }
    >
      {(hinted) => (
        <IconButton
          {...rest}
          ref={hinted}
          type="button"
          className={css.Counted}
          fill="None"
          aria-label={count > 0 ? `${label}, ${count}` : label}
          aria-pressed={lit}
          data-room-menu={opensMenu || undefined}
          onClick={(evt) => onPress(evt.currentTarget)}
        >
          {count > 0 && <CountBadge className={css.Count} count={count} />}
          <Icon size="400" src={icon} filled={lit} />
        </IconButton>
      )}
    </TooltipProvider>
  );
}
