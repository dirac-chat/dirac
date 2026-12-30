import React from 'react';
import classNames from 'classnames';
import { Box, Chip, Icon, Icons, Text, as } from 'folds';
import * as css from '../RoomTimeline.css';

const TimelineFloat = as<'div', css.TimelineFloatVariants>(
  ({ position, className, ...props }, ref) => (
    <Box
      className={classNames(css.TimelineFloat({ position }), className)}
      justifyContent="Center"
      alignItems="Center"
      gap="200"
      {...props}
      ref={ref}
    />
  )
);

type UnreadFloatProps = {
  onJump: () => void;
  onMarkAsRead: () => void;
};
/** At the top, while reading stopped further up than what is shown. */
export function UnreadFloat({ onJump, onMarkAsRead }: UnreadFloatProps) {
  return (
    <TimelineFloat position="Top" data-timeline-float>
      <Chip
        variant="Primary"
        radii="Pill"
        outlined
        before={<Icon size="50" src={Icons.MessageUnread} />}
        onClick={onJump}
      >
        <Text size="L400">Jump to Unread</Text>
      </Chip>
      <Chip
        variant="SurfaceVariant"
        radii="Pill"
        outlined
        before={<Icon size="50" src={Icons.CheckTwice} />}
        onClick={onMarkAsRead}
      >
        <Text size="L400">Mark as Read</Text>
      </Chip>
    </TimelineFloat>
  );
}

/** At the bottom, while the view is not at the newest message. */
export function LatestFloat({ onJump }: { onJump: () => void }) {
  return (
    <TimelineFloat position="Bottom" data-timeline-float>
      <Chip
        variant="SurfaceVariant"
        radii="Pill"
        outlined
        before={<Icon size="50" src={Icons.ArrowBottom} />}
        // Keep the soft keyboard up when jumping to the latest message:
        // cancel the default focus shift so the composer never blurs.
        onMouseDown={(evt: React.MouseEvent) => evt.preventDefault()}
        onClick={onJump}
      >
        <Text size="L400">Jump to Latest</Text>
      </Chip>
    </TimelineFloat>
  );
}
