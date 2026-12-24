import { Box, Icon, Icons, Text, as, toRem } from 'folds';
import React, { ReactNode } from 'react';
import classNames from 'classnames';
import { IdBeside } from '../user-id';
import * as css from './Reply.css';

type ReplyLayoutProps = {
  userColor?: string;
  username?: ReactNode;
  /** The user ID, where the name does not tell who it is. */
  userId?: string;
};
export const ReplyLayout = as<'div', ReplyLayoutProps>(
  ({ username, userId, userColor, className, children, ...props }, ref) => (
    <Box
      className={classNames(css.Reply, className)}
      alignItems="Center"
      gap="100"
      {...props}
      ref={ref}
    >
      <Box
        className={userId ? css.ReplyNameWithId : undefined}
        style={{ color: userColor, maxWidth: userId ? undefined : toRem(200) }}
        alignItems="Center"
        shrink="No"
      >
        <Icon className={css.ReplyArrow} size="100" src={Icons.ReplyArrow} />
        {userId ? <span className={css.ReplyName}>{username}</span> : username}
        {userId && <IdBeside userId={userId} />}
      </Box>
      <Box grow="Yes" className={css.ReplyContent}>
        {children}
      </Box>
    </Box>
  )
);

export const ThreadIndicator = as<'div'>(({ ...props }, ref) => (
  <Box
    shrink="No"
    className={css.ThreadIndicator}
    alignItems="Center"
    gap="100"
    {...props}
    ref={ref}
  >
    <Icon size="50" src={Icons.Thread} />
    <Text size="L400">Thread</Text>
  </Box>
));
