import React, { useState } from 'react';
import { Icons, as } from 'folds';
import { useSetAtom } from 'jotai';
import type { EventItem } from '../../../../backend/protocol.gen';
import type { IEncryptedFile, IImageInfo } from '../../../../types/matrix/common';
import { MATRIX_SPOILER_PROPERTY_NAME } from '../../../../types/matrix/common';
import { useMediaClient } from '../../../hooks/useMediaClient';
import { useMediaDownload } from '../../../hooks/useMediaDownload';
import {
  HIDE_USER_MEDIA_TITLE,
  UNHIDE_USER_MEDIA_TITLE,
  hiddenMediaKey,
  hiddenUserMediaKey,
  revealedMediaKey,
} from '../../../state/hiddenMedia';
import {
  useIsMediaHidden,
  useMediaVisibility,
  useSetMediaHidden,
} from '../../../state/hooks/hiddenMedia';
import { mediaStableId } from '../../../utils/downloadName';
import { mediaShownFor } from '../../../utils/media/mediaClient';
import { Item } from './MenuLine';
import { messageContent } from './messageEmojis';
import { MessageViewerState, useMessageViewerAtom } from './messageViewer';
import { QuickReactionsRow } from './QuickReactionsRow';

/**
 * How long what a menu opens waits for the menu to be gone. On a phone the
 * menu's sheet takes itself out of the browser's history, and what had opened
 * before that would be closed by it.
 */
const MENU_GONE_MS = 100;
export const afterMenu = (open: () => void): void => {
  window.setTimeout(open, MENU_GONE_MS);
};

export { Item };

export type ItemOf = { roomId: string; item: EventItem; onClose?: () => void };

/** Opens a dialog about an item once the menu it was asked from is gone. */
export const useOpenViewer = (onClose?: () => void) => {
  const setViewer = useSetAtom(useMessageViewerAtom());
  return (viewer: MessageViewerState) => {
    onClose?.();
    afterMenu(() => setViewer(viewer));
  };
};

export const MessageSourceCodeItem = as<'button', ItemOf>(
  ({ roomId, item, onClose, ...props }, ref) => {
    const open = useOpenViewer(onClose);
    return (
      <Item
        icon={Icons.BlockCode}
        onClick={() => open({ kind: 'source', roomId, item })}
        {...props}
        ref={ref}
      >
        View Source
      </Item>
    );
  }
);

export const MessageReportItem = as<'button', ItemOf>(
  ({ roomId, item, onClose, ...props }, ref) => {
    const open = useOpenViewer(onClose);
    const { eventId } = item;
    if (!eventId) return null;
    return (
      <Item
        icon={Icons.Warning}
        variant="Critical"
        onClick={() => open({ kind: 'report', roomId, eventId })}
        {...props}
        ref={ref}
      >
        Report
      </Item>
    );
  }
);

export { QuickReactionsRow };

type FileOf = {
  kind: 'image' | 'video' | 'sticker';
  url: string;
  encInfo?: IEncryptedFile;
  mimeType?: string;
  body?: string;
  filename?: string;
  markedAsSpoiler: boolean;
};
/** The picture or film of an item, whatever else its content says. */
const fileOf = (item: EventItem): FileOf | undefined => {
  const content = messageContent(item);
  if (!content) return undefined;
  let kind: FileOf['kind'] | undefined;
  if (item.body.t === 'sticker') kind = 'sticker';
  else if (content.msgtype === 'm.image') kind = 'image';
  else if (content.msgtype === 'm.video') kind = 'video';
  const encInfo = (content.file ?? undefined) as IEncryptedFile | undefined;
  const url = encInfo?.url ?? content.url;
  if (!kind || typeof url !== 'string') return undefined;
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
  return {
    kind,
    url,
    encInfo,
    mimeType: text((content.info as IImageInfo | undefined)?.mimetype),
    body: text(content.body),
    filename: text(content.filename),
    markedAsSpoiler: content[MATRIX_SPOILER_PROPERTY_NAME] === true,
  };
};

type OfItem = Required<ItemOf>;
type FileItemProps = OfItem & { file: FileOf };
function DownloadItem({ roomId, item, file, onClose }: FileItemProps) {
  const media = useMediaClient();
  const startDownload = useMediaDownload();
  const { url, encInfo, mimeType, body, filename } = file;
  return (
    <Item
      icon={Icons.Download}
      onClick={() => {
        const shownFor = { roomId, eventId: item.eventId };
        const src = mediaShownFor(media.mxcUrlToHttp(url) ?? '', shownFor);
        const stableId = mediaStableId(encInfo, url);
        startDownload({ src, encInfo, mimeType, filename, body, stableId, nameUrl: url });
        onClose();
      }}
    >
      Download Image
    </Item>
  );
}

function HideItem({ item, file, onClose }: Omit<FileItemProps, 'roomId'>) {
  const { hideLabel, hide } = useMediaVisibility({
    hideKey: hiddenMediaKey(file.url),
    revealKey: revealedMediaKey(file.url),
    senderId: item.sender,
    markedAsSpoiler: file.markedAsSpoiler,
  });
  // As it was when the menu opened: the menu keeps its items.
  const [label] = useState(hideLabel);
  if (!label) return null;
  return (
    <Item
      icon={label === 'Unhide' ? Icons.Eye : Icons.EyeBlind}
      onClick={() => {
        if (label === hideLabel) hide();
        onClose();
      }}
    >
      {label}
    </Item>
  );
}

/** What can be done with the picture or film of an item. */
export function FileItems({ roomId, item, onClose }: OfItem) {
  const file = fileOf(item);
  if (!file) return null;
  return (
    <>
      {file.kind === 'image' && (
        <DownloadItem roomId={roomId} item={item} file={file} onClose={onClose} />
      )}
      <HideItem item={item} file={file} onClose={onClose} />
    </>
  );
}

/** Covers all pictures and films of a person, for the account. */
export function HideMediaOfItem({ senderId, onClose }: { senderId: string; onClose: () => void }) {
  const key = hiddenUserMediaKey(senderId);
  const [hidden] = useState(useIsMediaHidden(key));
  const setHidden = useSetMediaHidden();
  return (
    <Item
      icon={Icons.ShieldUser}
      title={hidden ? UNHIDE_USER_MEDIA_TITLE : HIDE_USER_MEDIA_TITLE}
      onClick={() => {
        setHidden({ type: hidden ? 'SHOW' : 'HIDE', key });
        onClose();
      }}
    >
      {hidden ? 'Unhide media' : 'Hide media'}
    </Item>
  );
}
