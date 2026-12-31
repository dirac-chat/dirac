import React, { ComponentProps, forwardRef } from 'react';
import classNames from 'classnames';
import { Box } from 'folds';
import * as css from './RoomInputPlaceholder.css';

/** Stands where the message box would, in a room that takes no messages. */
export const RoomInputPlaceholder = forwardRef<HTMLDivElement, ComponentProps<typeof Box>>(
  ({ className, ...props }, ref) => (
    <Box className={classNames(css.Placeholder, className)} {...props} ref={ref} />
  )
);
RoomInputPlaceholder.displayName = 'RoomInputPlaceholder';
