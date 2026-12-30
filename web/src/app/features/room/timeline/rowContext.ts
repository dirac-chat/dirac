import { MouseEventHandler } from 'react';
import { HTMLReactParserOptions } from 'html-react-parser';
import { Opts as LinkifyOpts } from 'linkifyjs';
import { ImageThumbnailPreference } from '../../../components/message';
import { type SettingValue } from '../../../state/preferences';
import { makeStateEventParser, StateEventLike } from '../stateEventParser';
import { SenderLook } from '../../../hooks/usePowerTags';
import { EventItem, Focus, UserRef } from '../../../../backend/protocol.gen';

/** What every row of a timeline is given alike: it stays the same object until one of these changes. */
export type TimelineRowContext = {
  /** The account the timeline is shown to: the texts it kept are its own. */
  account: string;
  roomId: string;
  focus: Focus;
  showHidden: boolean;
  messageSpacing: SettingValue<'messageSpacing'>;
  messageLayout: SettingValue<'messageLayout'>;
  canRedact: boolean;
  canDeleteOwn: boolean;
  canSendReaction: boolean;
  canPinEvent: boolean;
  pinned: ReadonlySet<string>;
  hideActivity: boolean;
  showDeveloperTools: boolean;
  mediaAutoLoad: boolean;
  showUrlPreview: boolean;
  htmlReactParserOptions: HTMLReactParserOptions;
  linkifyOpts: LinkifyOpts;
  /** The color of a sender's name and the icon of their power tag. */
  senderLook: (userId: string) => SenderLook;
  hour24Clock: boolean;
  dateFormatString: string;
  nameOf: (userId: string, profile?: UserRef) => string;
  /** Whether the ID belongs beside the name (`senderNameShared`). */
  nameShared: (userId: string, profile: boolean) => boolean;
  /** A name where nothing can stand beside it (`nameWithId`). */
  sayName: (userId: string, profile?: UserRef) => string;
  parseState: (event: StateEventLike) => ReturnType<ReturnType<typeof makeStateEventParser>>;
  onUserClick: MouseEventHandler<HTMLButtonElement>;
  onUsernameClick: MouseEventHandler<HTMLButtonElement>;
  onReply: (item: EventItem, startThread?: boolean) => void;
  /** Answering has somewhere to go: the composer is there, and not busy with an edit. */
  offersReply: boolean;
  onReactionToggle: (itemId: string, key: string, shortcode?: string, source?: 'join') => void;
  onEdit: (item?: EventItem) => void;
  /** Whether an edit that opens with kept words may take the focus. */
  mayEditTakeFocus: () => boolean;
  onPinToggle: (eventId: string) => void;
  onOpenThread?: (eventId: string) => void;
  onOpenReply: MouseEventHandler;
  /** Shows or hides what a message no longer says: the text it had before it was deleted. */
  onToggleHiddenContent: (eventId: string) => void;
  /** Opens the timeline's image viewer on a picture. */
  onImageViewerRequest: (eventId: string, alt: string) => void;
  /** The size of pictures in the timeline, when they show as thumbnails. */
  thumbnailPreference?: ImageThumbnailPreference;
  /** Groups of pictures lay out in rows instead of one strip. */
  wrapImageGroups: boolean;
};

export type TimelineRowProps = {
  item: EventItem;
  /** For the end of a poll: the poll it ended. */
  poll?: EventItem;
  /** For a group of pictures: its pictures, this one first. */
  images?: EventItem[];
  /** For a group of pictures: the one to mark. */
  highlightId?: string;
  collapse: boolean;
  highlight: boolean;
  edit: boolean;
  /** What the message no longer says is shown. */
  hiddenContentVisible: boolean;
  ctx: TimelineRowContext;
};
