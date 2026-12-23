// What a message shows, by its kind. All of its content comes from a stranger:
// it is looked at here, once, and what does not make sense stands as a line in
// the place of that one message.

import React, { CSSProperties, ReactNode, useMemo } from 'react';
import { Box, Chip, Icon, Icons, Text, config } from 'folds';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import {
  IAudioContent,
  IAudioInfo,
  IFileContent,
  IFileInfo,
  IImageContent,
  IThumbnailContent,
  IVideoContent,
  IVideoInfo,
  MATRIX_SPOILER_PROPERTY_NAME,
  MATRIX_SPOILER_REASON_PROPERTY_NAME,
} from '../../../types/matrix/common';
import { parseGeoUri, shownHeight } from '../../utils/common';
import { JUMBO_EMOJI_REG } from '../../utils/regex';
import { trimReplyFromBody, trimReplyFromFormattedBody } from '../../utils/room';
import { addressesOf, getSpoileredUrls } from '../../utils/spoilerUrls';
import { nameApart } from '../nameApart';
import { AttachmentCard, AttachmentTile } from './attachment';
import {
  AudioContentProps,
  DownloadIconButton,
  ImageContentProps,
  MessageBrokenContent,
  MessageFile,
  MessageNote,
  MessageUnsupportedContent,
  VideoContentProps,
} from './content';
import { FileHeader } from './FileHeader';
import { MessageTextBody } from './layout';

const PICTURE_WIDTH = 300;
const PICTURE_MAX_HEIGHT = 400;
const STICKER_WIDTH = 152;

type Unknown = Record<string, unknown>;

const isObject = (value: unknown): value is Unknown =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** Says that a message makes no sense. */
function Broken() {
  return (
    <Text>
      <MessageBrokenContent />
    </Text>
  );
}

export function UnsupportedContent() {
  return (
    <Text>
      <MessageUnsupportedContent />
    </Text>
  );
}

export function MBadEncrypted({ reason }: { reason?: string | null }) {
  return (
    <Text>
      <MessageNote icon={Icons.Lock}>
        {reason
          ? `This message could not be decrypted: ${reason}`
          : 'This message could not be decrypted.'}
      </MessageNote>
    </Text>
  );
}

/** The mark of a message that was edited, after its words. */
export function MessageEditedContent() {
  return (
    <Text as="span" size="T200" priority="300" data-copy="skip" style={{ unicodeBidi: 'isolate' }}>
      {' (edited)'}
    </Text>
  );
}

/** The addresses within the spoilers of a text, each with the reason its sender gave. */
export type SpoileredUrls = Map<string, string | undefined>;

type TextContentProps = {
  /** What the message says of itself: `body`, and `formatted_body`. */
  content: object;
  edited?: boolean;
  style?: CSSProperties;
  renderBody: (props: { body: string; customBody?: string }) => ReactNode;
  renderUrlsPreview?: (urls: string[], spoileredUrls?: SpoileredUrls) => ReactNode;
};

/** The words of a message, as emoji alone or in their usual size, with what they link to. */
function Words({
  content,
  edited,
  style,
  renderBody,
  renderUrlsPreview,
  notice,
  teller,
}: TextContentProps & { notice?: boolean; teller?: string }) {
  const { body: said, formatted_body: formatted } = content as Unknown;
  const body = typeof said === 'string' ? trimReplyFromBody(said) : undefined;
  const customBody =
    typeof formatted === 'string' && formatted ? trimReplyFromFormattedBody(formatted) : undefined;
  const previewed = !!renderUrlsPreview;

  const [urls, spoilered] = useMemo(() => {
    const found = previewed && body ? addressesOf(body, customBody) : [];
    return [found, found.length > 0 ? getSpoileredUrls(customBody, found) : undefined];
  }, [previewed, body, customBody]);

  if (body === undefined || (!body.trim() && !customBody?.trim())) return <Broken />;

  const emojiAlone =
    JUMBO_EMOJI_REG.test(body.trim()) &&
    // Words between colons are an emoji only where the formatted text has it.
    (!body.includes(':') || !!customBody?.includes('data-mx-emoticon'));

  return (
    <>
      <MessageTextBody
        preWrap={customBody === undefined}
        jumboEmoji={emojiAlone && teller === undefined}
        emote={teller !== undefined}
        notice={notice}
        style={style}
      >
        {teller !== undefined && (
          <b data-emote-name style={{ fontWeight: config.fontWeight.W500 }}>
            {nameApart(teller)}{' '}
          </b>
        )}
        {renderBody({ body, customBody })}
        {edited && <MessageEditedContent />}
      </MessageTextBody>
      {urls.length > 0 && renderUrlsPreview?.(urls, spoilered)}
    </>
  );
}

export function MText(props: TextContentProps) {
  return <Words {...props} />;
}

export function MNotice(props: TextContentProps) {
  return <Words {...props} notice />;
}

export function MEmote({ displayName, ...props }: TextContentProps & { displayName: string }) {
  return <Words {...props} teller={displayName} />;
}

type SentFile<Info> = {
  file: MessageFile;
  info: Info;
  spoiler: { markedAsSpoiler: boolean; spoilerReason?: string };
};

const isText = (value: unknown) =>
  value === undefined || value === null || typeof value === 'string';

/** The file a message names, or nothing where it names none or does so in no sensible way. */
const sentFile = <Info,>(content: unknown, unnamed: string): SentFile<Info> | undefined => {
  if (!isObject(content)) return undefined;
  const { body, filename, file } = content;
  const info = isObject(content.info) ? content.info : {};
  const url = isObject(file) ? file.url : content.url;
  if (typeof url !== 'string' || !/^mxc:\/\/[^/]+\/[^/?#]/.test(url)) return undefined;
  if (![body, filename, info.mimetype].every(isText)) return undefined;
  const name = [filename, body].find((text) => typeof text === 'string' && text.trim());
  const reason = content[MATRIX_SPOILER_REASON_PROPERTY_NAME];
  return {
    file: {
      body: (name as string | undefined) ?? unnamed,
      url,
      mimeType: (info.mimetype as string | null | undefined) ?? undefined,
      encInfo: isObject(file) ? (file as unknown as EncryptedAttachmentInfo) : undefined,
    },
    info: info as Info,
    spoiler: {
      markedAsSpoiler: content[MATRIX_SPOILER_PROPERTY_NAME] === true,
      spoilerReason: typeof reason === 'string' && reason ? reason : undefined,
    },
  };
};

type PictureProps = Pick<
  ImageContentProps,
  | 'body'
  | 'url'
  | 'mimeType'
  | 'info'
  | 'encInfo'
  | 'markedAsSpoiler'
  | 'spoilerReason'
  | 'stickerSize'
>;

type MImageProps = {
  content: IImageContent;
  renderImageContent: (props: PictureProps) => ReactNode;
  outlined?: boolean;
};

export function MImage({ content, renderImageContent, outlined }: MImageProps) {
  const sent = sentFile<NonNullable<PictureProps['info']>>(content, 'Image');
  if (!sent) return <Broken />;
  const { file, info, spoiler } = sent;
  return (
    <AttachmentTile
      outlined={outlined}
      width={PICTURE_WIDTH}
      height={Math.min(shownHeight(info, PICTURE_WIDTH), PICTURE_MAX_HEIGHT)}
    >
      {renderImageContent({ ...file, ...spoiler, info })}
    </AttachmentTile>
  );
}

export function MSticker({ content, renderImageContent }: Omit<MImageProps, 'outlined'>) {
  const sent = sentFile<NonNullable<PictureProps['info']>>(content, 'Sticker');
  if (!sent) return <Broken />;
  const { file, info, spoiler } = sent;
  return (
    <AttachmentTile bare width={STICKER_WIDTH} height={shownHeight(info, STICKER_WIDTH)}>
      {renderImageContent({ ...file, ...spoiler, info, stickerSize: STICKER_WIDTH })}
    </AttachmentTile>
  );
}

/** Whether a type is of this kind; one that says nothing may be. */
const maybeOf = (kind: 'audio' | 'video', mimeType: string | undefined): boolean =>
  !mimeType || mimeType.toLowerCase().startsWith(`${kind}/`) || /^application\/ogg/i.test(mimeType);

type MVideoProps = {
  content: IVideoContent;
  renderAsFile: () => ReactNode;
  renderVideoContent: (
    props: Pick<
      VideoContentProps,
      'body' | 'url' | 'mimeType' | 'encInfo' | 'markedAsSpoiler' | 'spoilerReason'
    > & { info: IVideoInfo & IThumbnailContent }
  ) => ReactNode;
  outlined?: boolean;
};

export function MVideo({ content, renderAsFile, renderVideoContent, outlined }: MVideoProps) {
  const sent = sentFile<IVideoInfo & IThumbnailContent>(content, 'Video');
  if (!sent) return <Broken />;
  const { file, info, spoiler } = sent;
  if (!maybeOf('video', file.mimeType)) return renderAsFile();
  return (
    <AttachmentTile
      outlined={outlined}
      width={PICTURE_WIDTH}
      height={Math.min(shownHeight(info, PICTURE_WIDTH), PICTURE_MAX_HEIGHT)}
      header={<FileHeader {...file} after={<DownloadIconButton {...file} info={info} />} />}
    >
      {renderVideoContent({ ...file, ...spoiler, info })}
    </AttachmentTile>
  );
}

type MAudioProps = {
  content: IAudioContent;
  renderAsFile: () => ReactNode;
  renderAudioContent: (
    props: Pick<AudioContentProps, 'url' | 'mimeType' | 'encInfo' | 'info'>
  ) => ReactNode;
  outlined?: boolean;
};

export function MAudio({ content, renderAsFile, renderAudioContent, outlined }: MAudioProps) {
  const sent = sentFile<IAudioInfo>(content, 'Audio');
  if (!sent) return <Broken />;
  const { file, info } = sent;
  const { url, mimeType, encInfo } = file;
  if (!maybeOf('audio', mimeType)) return renderAsFile();
  return (
    <AttachmentCard
      outlined={outlined}
      header={<FileHeader {...file} after={<DownloadIconButton {...file} info={info} />} />}
    >
      {renderAudioContent({ url, mimeType, encInfo, info })}
    </AttachmentCard>
  );
}

type MFileProps = {
  content: IFileContent;
  renderFileContent: (props: MessageFile & { info: IFileInfo }) => ReactNode;
  outlined?: boolean;
};

export function MFile({ content, renderFileContent, outlined }: MFileProps) {
  const sent = sentFile<IFileInfo>(content, 'File');
  if (!sent) return <Broken />;
  const { file, info } = sent;
  return (
    <AttachmentCard outlined={outlined} header={<FileHeader {...file} />}>
      {renderFileContent({ ...file, info })}
    </AttachmentCard>
  );
}

export function MLocation({ content }: { content: object }) {
  const { body, geo_uri: uri } = content as Unknown;
  const place = typeof uri === 'string' ? parseGeoUri(uri) : undefined;
  const latitude = Number(place?.latitude);
  const longitude = Number(place?.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return <Broken />;
  const map = `https://www.openstreetmap.org/?mlat=${latitude}&mlon=${longitude}#map=16/${latitude}/${longitude}`;
  return (
    <Box direction="Column" alignItems="Start" gap="100">
      <MessageTextBody preWrap>
        {typeof body === 'string' && body.trim() ? body : `Location ${latitude}, ${longitude}`}
      </MessageTextBody>
      <Chip
        as="a"
        href={map}
        target="_blank"
        rel="noreferrer noopener"
        variant="Primary"
        radii="Pill"
        before={<Icon src={Icons.External} size="50" />}
      >
        <Text size="B300">Open Location</Text>
      </Chip>
    </Box>
  );
}
