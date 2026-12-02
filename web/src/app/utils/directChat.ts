/** A room's member event, as `room.getState` gives it. */
export type MemberStateEvent = {
  state_key?: string;
  origin_server_ts?: number;
  content?: Record<string, unknown> & { membership?: string };
};

/**
 * Who a room turned into a direct chat is with: the member other than the
 * account who has been in it longest, or, when nobody else is in it, whoever
 * else it has known longest. The account itself when there is nobody else.
 */
export const directChatPartner = (members: MemberStateEvent[], account: string): string => {
  const oldest = (events: MemberStateEvent[]) =>
    events
      .filter((event) => typeof event.state_key === 'string' && event.state_key !== account)
      .reduce<MemberStateEvent | undefined>(
        (found, event) =>
          !found || (event.origin_server_ts ?? Infinity) < (found.origin_server_ts ?? Infinity)
            ? event
            : found,
        undefined
      )?.state_key;
  return (
    oldest(members.filter((event) => event.content?.membership === 'join')) ??
    oldest(members) ??
    account
  );
};
