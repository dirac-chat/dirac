import React, { ComponentPropsWithoutRef, forwardRef } from 'react';
import classNames from 'classnames';
import { Box } from 'folds';
import * as css from './RoomInputPlaceholder.css';

/** Stands in the message box's place where nothing can be written, and says why. */
export const RoomInputPlaceholder = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof Box<'div'>>
>(({ className, ...props }, ref) => (
  <Box className={classNames(css.RoomInputPlaceholder, className)} {...props} ref={ref} />
));
RoomInputPlaceholder.displayName = 'RoomInputPlaceholder';
