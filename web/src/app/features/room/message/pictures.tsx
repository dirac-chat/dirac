import React from 'react';
import type { EventItem } from '../../../../backend/protocol.gen';
import type { IImageContent } from '../../../../types/matrix/common';
import { ImageViewer } from '../../../components/image-viewer';
import { Image } from '../../../components/media';
import {
  ImageContent,
  ImageThumbnailPreference,
  MImage,
  MSticker,
} from '../../../components/message';

type PictureProps = {
  item: EventItem;
  /** What the message says of its picture. */
  content: IImageContent;
  /** Shown by itself, or only once it is pressed. */
  mediaAutoLoad?: boolean;
  thumbnailPreference?: ImageThumbnailPreference;
  /** Opens the room's viewer at this message; absent where there is none. */
  openViewer?: (alt: string) => void;
  showDeveloperTools?: boolean;
};

type PictureFile = Parameters<Parameters<typeof MImage>[0]['renderImageContent']>[0];

/** The file of a picture, shown in the same way for every kind of message. */
const showFile = (
  file: PictureFile,
  {
    item,
    mediaAutoLoad,
    thumbnailPreference,
    openViewer,
    showDeveloperTools,
  }: Omit<PictureProps, 'content'>
) => (
  <ImageContent
    {...file}
    senderId={item.sender}
    autoPlay={mediaAutoLoad}
    thumbnailPreference={thumbnailPreference}
    onImageViewerRequest={openViewer}
    showDeveloperTools={showDeveloperTools}
    renderImage={(image) => <Image {...image} />}
    renderViewer={(viewer) => <ImageViewer {...viewer} />}
  />
);

/** A picture in a group. With `outlined` it has a thin edge around it. */
export function GroupPicture({
  content,
  outlined,
  ...picture
}: PictureProps & { outlined?: boolean }) {
  return (
    <MImage
      content={content}
      outlined={outlined}
      renderImageContent={(file) => showFile(file, picture)}
    />
  );
}

export function StickerPicture({ content, ...picture }: PictureProps) {
  return <MSticker content={content} renderImageContent={(file) => showFile(file, picture)} />;
}
