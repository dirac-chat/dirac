import React, { ReactNode } from 'react';
import classNames from 'classnames';
import { Icon, Icons, Text, as } from 'folds';
import { IdBeside } from '../user-id';
import * as css from './Reply.css';

/** Says that a message is in a thread. */
export const ThreadIndicator = as<'div'>(({ as: Element = 'div', className, ...props }, ref) => (
  <Element className={classNames(css.Thread, className)} {...props} ref={ref}>
    <Icon size="50" src={Icons.Thread} />
    <Text as="span" size="L400">
      Thread
    </Text>
  </Element>
));

type ReplyLayoutProps = {
  userColor?: string;
  username?: ReactNode;
  /** Shown beside a name that does not tell by itself who it is. */
  userId?: string;
};

/** One line for the message that is answered: who wrote it, and how it begins. */
export const ReplyLayout = as<'div', ReplyLayoutProps>(
  ({ as: Element = 'div', userColor, username, userId, className, children, ...props }, ref) => (
    <Element className={classNames(css.Line, className)} {...props} ref={ref}>
      <span className={classNames(css.Who, userId && css.WhoWithId)} style={{ color: userColor }}>
        <Icon className={css.Arrow} size="100" src={Icons.ReplyArrow} />
        {username && <span className={css.Name}>{username}</span>}
        {userId && <IdBeside userId={userId} className={css.Id} />}
      </span>
      <span className={css.Words}>{children}</span>
    </Element>
  )
);
