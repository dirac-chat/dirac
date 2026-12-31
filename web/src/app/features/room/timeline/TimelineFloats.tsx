import React, { MouseEventHandler } from 'react';
import { Chip, Icon, IconSrc, Icons, Text } from 'folds';
import * as css from './timelineParts.css';

type FloatButtonProps = {
  variant: 'Primary' | 'SurfaceVariant';
  onMouseDown?: MouseEventHandler<HTMLButtonElement>;
  icon: IconSrc;
  onPress: () => void;
  children: string;
};

function FloatButton({ icon, onPress, children, ...props }: FloatButtonProps) {
  return (
    <Chip
      {...props}
      size="400"
      radii="Pill"
      outlined
      before={<Icon size="50" src={icon} />}
      onClick={onPress}
    >
      <Text as="span" size="L400">
        {children}
      </Text>
    </Chip>
  );
}

type UnreadFloatProps = {
  onJump: () => void;
  onMarkAsRead: () => void;
};

/** Offered while the unread messages begin further up. */
export function UnreadFloat({ onJump, onMarkAsRead }: UnreadFloatProps) {
  return (
    <div className={css.FloatAtTop} data-timeline-float>
      <FloatButton variant="Primary" icon={Icons.MessageUnread} onPress={onJump}>
        Jump to Unread
      </FloatButton>
      <FloatButton variant="SurfaceVariant" icon={Icons.CheckTwice} onPress={onMarkAsRead}>
        Mark as Read
      </FloatButton>
    </div>
  );
}

/** Offered while the newest messages are out of view. */
export function LatestFloat({ onJump }: { onJump: () => void }) {
  return (
    <div className={css.FloatAtBottom} data-timeline-float>
      <FloatButton
        variant="SurfaceVariant"
        icon={Icons.ArrowBottom}
        onPress={onJump}
        // The message box keeps the focus, and a phone its keyboard.
        onMouseDown={(evt) => evt.preventDefault()}
      >
        Jump to Latest
      </FloatButton>
    </div>
  );
}
