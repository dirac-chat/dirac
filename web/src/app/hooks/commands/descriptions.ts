/** The slash commands by the name that is typed. */
export enum Command {
  Me = 'me',
  Notice = 'notice',
  Shrug = 'shrug',
  StartDm = 'startdm',
  Join = 'join',
  Leave = 'leave',
  Invite = 'invite',
  DisInvite = 'disinvite',
  Kick = 'kick',
  Ban = 'ban',
  UnBan = 'unban',
  Ignore = 'ignore',
  UnIgnore = 'unignore',
  MyRoomNick = 'myroomnick',
  MyRoomAvatar = 'myroomavatar',
  ConvertToDm = 'converttodm',
  ConvertToRoom = 'converttoroom',
  TableFlip = 'tableflip',
  UnFlip = 'unflip',
  Delete = 'delete',
  Acl = 'acl',
  Poll = 'poll',
}

/** What each command says of itself, in the order in which they are offered. */
export const DESCRIPTIONS: Record<Command, string> = {
  [Command.Me]: 'Send action message',
  [Command.Notice]: 'Send notice message',
  [Command.Shrug]: 'Send ¯\\_(ツ)_/¯ as message',
  [Command.TableFlip]: 'Send (╯°□°)╯︵ ┻━┻ as message',
  [Command.UnFlip]: 'Send ┬─┬ノ( º_ºノ) as message',
  [Command.StartDm]: 'Start a direct chat. For example, /startdm userId1',
  [Command.Join]: 'Join rooms by address. For example, /join address1 address2',
  [Command.Leave]: 'Leave this room or others by ID.',
  [Command.Invite]: 'Invite people to this room. For example, /invite userId1 userId2 [-r reason]',
  [Command.DisInvite]:
    'Cancel pending invitations to this room. For example, /disinvite userId1 userId2 [-r reason]',
  [Command.Kick]:
    'Kick users by user ID or server name. For example, /kick userId1 userId2 servername [-r reason]',
  [Command.Ban]:
    'Ban users by user ID or server name. For example, /ban userId1 userId2 servername [-r reason]',
  [Command.UnBan]: 'Unban users from this room. For example, /unban userId1 userId2',
  [Command.Ignore]: 'Block users. For example, /ignore userId1 userId2',
  [Command.UnIgnore]: 'Unblock users. For example, /unignore userId1 userId2',
  [Command.MyRoomNick]: 'Change your display name in this room.',
  [Command.MyRoomAvatar]:
    'Change your avatar in this room. /myroomavatar mxc://xyzabc to set, /myroomavatar (or reset) to revert to your account avatar.',
  [Command.ConvertToDm]: 'Mark this room as a direct chat for your account',
  [Command.ConvertToRoom]: 'Remove this room from your direct chats',
  [Command.Delete]:
    'Delete messages by user or server. For example, /delete userId1 servername -past 1d|2h|5m|30s [-t m.room.message] [-r spam]',
  [Command.Acl]:
    'Manage server access control list. Example /acl [-a servername1] [-d servername2] [-ra servername1] [-rd servername2]',
  [Command.Poll]: 'Create a poll',
};
