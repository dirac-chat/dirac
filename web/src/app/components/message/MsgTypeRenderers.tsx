// What a message shows, by its kind. All of its content comes from a stranger:
// it is looked at here, once, and what does not make sense stands as a line in
// the place of that one message.

import React, { CSSProperties, ReactNode, useMemo, useState } from 'react';
import { Box, Chip, Icon, Icons, Text } from 'folds';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import {
  IAudioContent,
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
import { FALLBACK_MIMETYPE, isDrawingMimeType, knownMimeType } from '../../utils/mimeTypes';
import { plainBodyOf, trimReplyFromBody, trimReplyFromFormattedBody } from '../../utils/room';
import { addressesOf, getSpoileredUrls } from '../../utils/spoilerUrls';
import { IdBeside } from '../user-id';
import { AttachmentCard, AttachmentTile } from './attachment';
import {
  AudioContentProps,
  DownloadFile,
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
import { usePicturesHeld } from '../../state/hooks/picturesHeld';

const FILE_WIDTH = 300;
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

export function MBadEncrypted() {
  return (
    <Text>
      <MessageNote icon={Icons.Lock}>This message couldn’t be decrypted.</MessageNote>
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
  tellerId,
}: TextContentProps & { notice?: boolean; teller?: string; tellerId?: string }) {
  const { body: said, formatted_body: formatted } = content as Unknown;
  const customBody = typeof formatted === 'string' ? formatted : undefined;
  const previewed = !!renderUrlsPreview;
  const held = usePicturesHeld();

  // Looking for addresses and emoji reads the whole text, which rarely changes.
  const words = useMemo(() => {
    if (typeof said !== 'string') return undefined;
    const body = trimReplyFromBody(said);
    const urls = previewed ? addressesOf(body, customBody) : [];
    return {
      body,
      urls,
      // What is quoted hides nothing in the answer to it.
      spoilered:
        urls.length > 0 && customBody !== undefined
          ? getSpoileredUrls(trimReplyFromFormattedBody(customBody), urls)
          : undefined,
      emojiAlone:
        JUMBO_EMOJI_REG.test(body) &&
        // Words between colons are an emoji only where the formatted text has it.
        (!body.includes(':') || !!customBody?.includes('data-mx-emoticon')),
    };
  }, [said, customBody, previewed]);

  if (!words) return <Broken />;
  const { body, urls, spoilered } = words;
  // Names are read at the size of the text.
  const emojiAlone = words.emojiAlone && !(held && customBody?.includes('data-mx-emoticon'));

  return (
    <>
      <MessageTextBody
        preWrap={customBody === undefined}
        jumboEmoji={emojiAlone}
        emote={teller !== undefined}
        notice={notice}
        style={style}
      >
        {teller !== undefined && <b data-emote-name>{`${teller} `}</b>}
        {tellerId && (
          <>
            <IdBeside userId={tellerId} />{' '}
          </>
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

type MEmoteProps = TextContentProps & {
  displayName: string;
  /** The sender's ID, where the name does not tell who it is. */
  userId?: string;
};
export function MEmote({ displayName, userId, ...props }: MEmoteProps) {
  return <Words {...props} teller={displayName} tellerId={userId} />;
}

type Picture = Pick<
  ImageContentProps,
  | 'body'
  | 'filename'
  | 'url'
  | 'mimeType'
  | 'info'
  | 'encInfo'
  | 'markedAsSpoiler'
  | 'spoilerReason'
>;

/** Where the file of a message is, what it says of it, and whether it covers it. */
type Sent = {
  url: string;
  encInfo?: EncryptedAttachmentInfo;
  /** As the message has it, and nothing where that is no object. */
  info: Unknown;
  mimeType?: string;
  covered: Pick<Picture, 'markedAsSpoiler' | 'spoilerReason'>;
};

/** What a message names as its file, or nothing where it names none. */
const sentIn = (content: unknown): Sent | undefined => {
  if (!isObject(content)) return undefined;
  const file = isObject(content.file) ? content.file : undefined;
  const url = file?.url ?? content.url;
  const info = isObject(content.info) ? content.info : {};
  const { mimetype } = info;
  if (typeof url !== 'string' || !(mimetype == null || typeof mimetype === 'string')) {
    return undefined;
  }
  const reason = content[MATRIX_SPOILER_REASON_PROPERTY_NAME];
  return {
    url,
    encInfo: file as EncryptedAttachmentInfo | undefined,
    info,
    mimeType: mimetype ?? undefined,
    covered: {
      markedAsSpoiler: content[MATRIX_SPOILER_PROPERTY_NAME] === true,
      spoilerReason: typeof reason === 'string' ? reason : undefined,
    },
  };
};

/** What the file of a message is called, or nothing where that is no name. */
const nameOf = (content: unknown, unnamed: string): string | undefined => {
  if (!isObject(content)) return undefined;
  const name = content.filename ?? content.body ?? unnamed;
  return typeof name === 'string' ? name : undefined;
};

/** What a message says of its picture or film: a caption, or else its name. */
const wordsOf = (content: object, unsaid: string): string => plainBodyOf({ ...content }) || unsaid;

type MFileProps = {
  content: IFileContent;
  renderFileContent: (props: MessageFile & { info: IFileInfo }) => ReactNode;
  outlined?: boolean;
};

export function MFile({ content, renderFileContent, outlined }: MFileProps) {
  const sent = sentIn(content);
  const name = nameOf(content as Unknown, '');
  if (!sent || name === undefined) return <Broken />;
  const { url, encInfo, info, mimeType = FALLBACK_MIMETYPE } = sent;
  const { filename, body } = content;
  return (
    <AttachmentCard
      outlined={outlined}
      header={<FileHeader body={filename ?? body ?? 'Unnamed File'} mimeType={mimeType} />}
    >
      {renderFileContent({ body: filename ?? body ?? 'File', url, mimeType, encInfo, info })}
    </AttachmentCard>
  );
}

type MImageProps = {
  content: IImageContent;
  renderImageContent: (
    props: Picture & Pick<ImageContentProps, 'stickerSize' | 'onNotAPicture'>
  ) => ReactNode;
  outlined?: boolean;
};

export function MImage({ content, renderImageContent, outlined }: MImageProps) {
  /** The address of a file that is no picture, whatever its message says. */
  const [other, setOther] = useState<string>();
  const sent = sentIn(content);
  if (!sent) return <Broken />;
  const { url, encInfo, info, mimeType, covered } = sent;
  const drawable = !isDrawingMimeType(mimeType) || !!info.thumbnail_file || !!info.thumbnail_url;
  if (!drawable || other === url) {
    return (
      <MFile
        content={{ ...content, msgtype: 'm.file' }}
        renderFileContent={(file) => <DownloadFile {...file} />}
        outlined={outlined}
      />
    );
  }
  return (
    <AttachmentCard
      outlined={outlined}
      tile={
        <AttachmentTile width={FILE_WIDTH} height={shownHeight(info, FILE_WIDTH)}>
          {renderImageContent({
            body: wordsOf(content, 'Image'),
            filename: typeof content.filename === 'string' ? content.filename : undefined,
            url,
            encInfo,
            info,
            mimeType,
            ...covered,
            onNotAPicture: () => setOther(url),
          })}
        </AttachmentTile>
      }
    />
  );
}

export function MSticker({ content, renderImageContent }: Omit<MImageProps, 'outlined'>) {
  const sent = sentIn(content);
  if (!sent) return <MessageBrokenContent />;
  const { url, encInfo, info, mimeType, covered } = sent;
  return (
    <AttachmentTile width={STICKER_WIDTH} height={shownHeight(info, STICKER_WIDTH)}>
      {renderImageContent({
        body: wordsOf(content, 'Sticker'),
        url,
        encInfo,
        info,
        mimeType,
        ...covered,
        stickerSize: STICKER_WIDTH,
      })}
    </AttachmentTile>
  );
}

/** The type a film or sound is played as, or nothing where it is none that is played here. */
const playedAs = (kind: 'audio' | 'video', mimeType?: string): string | undefined => {
  const type = knownMimeType(mimeType);
  return type.startsWith(`${kind}/`) ? type : undefined;
};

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
  const sent = sentIn(content);
  const mimeType = playedAs('video', sent?.mimeType);
  if (sent && !mimeType) return renderAsFile();
  const name = nameOf(content as Unknown, 'Video');
  if (!sent || !mimeType || name === undefined) return <Broken />;
  const { url, encInfo, info, covered } = sent;
  const file = { body: name, url, mimeType, encInfo };
  return (
    <AttachmentCard
      outlined={outlined}
      header={
        <FileHeader body={name} mimeType={mimeType} after={<DownloadIconButton {...file} />} />
      }
      tile={
        <AttachmentTile width={FILE_WIDTH} height={shownHeight(info, FILE_WIDTH)}>
          {renderVideoContent({ ...file, body: wordsOf(content, 'Video'), info, ...covered })}
        </AttachmentTile>
      }
    />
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
  const sent = sentIn(content);
  const mimeType = playedAs('audio', sent?.mimeType);
  if (sent && !mimeType) return renderAsFile();
  const name = nameOf(content as Unknown, 'Audio');
  if (!sent || !mimeType || name === undefined) return <Broken />;
  const { url, encInfo, info } = sent;
  const file = { body: name, url, mimeType, encInfo };
  return (
    <AttachmentCard
      outlined={outlined}
      header={
        <FileHeader body={name} mimeType={mimeType} after={<DownloadIconButton {...file} />} />
      }
    >
      {renderAudioContent({ url, mimeType, encInfo, info })}
    </AttachmentCard>
  );
}

export function MLocation({ content }: { content: object }) {
  const { geo_uri: uri } = content as Unknown;
  const place = typeof uri === 'string' ? parseGeoUri(uri) : undefined;
  if (!place) return <Broken />;
  const { latitude, longitude } = place;
  const map = `https://www.openstreetmap.org/?mlat=${latitude}&mlon=${longitude}#map=16/${latitude}/${longitude}`;
  return (
    <Box direction="Column" alignItems="Start" gap="100">
      <Text>{uri as string}</Text>
      <Chip
        as="a"
        href={map}
        target="_blank"
        rel="noreferrer noopener"
        variant="Primary"
        radii="Pill"
        before={<Icon src={Icons.External} size="50" />}
      >
        <Text size="B300">Open in OpenStreetMap</Text>
      </Chip>
    </Box>
  );
}
