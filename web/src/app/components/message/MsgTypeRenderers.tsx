import React, { CSSProperties, ReactNode, useMemo, useState } from 'react';
import { Box, Chip, Icon, Icons, Text, toRem } from 'folds';
import { JUMBO_EMOJI_REG, URL_REG } from '../../utils/regex';
import { getSpoileredUrls } from '../../utils/spoilerUrls';
import { trimReplyFromBody, trimReplyFromFormattedBody } from '../../utils/room';
import { MessageTextBody } from './layout';
import {
  DownloadFile,
  MessageBadEncryptedContent,
  MessageBrokenContent,
  MessageDeletedContent,
  MessageEditedContent,
  MessageUnsupportedContent,
} from './content';
import {
  IAudioContent,
  IAudioInfo,
  IEncryptedFile,
  IFileContent,
  IFileInfo,
  IImageContent,
  IImageInfo,
  IThumbnailContent,
  IVideoContent,
  IVideoInfo,
  MATRIX_SPOILER_PROPERTY_NAME,
  MATRIX_SPOILER_REASON_PROPERTY_NAME,
} from '../../../types/matrix/common';
import {
  FALLBACK_MIMETYPE,
  getBlobSafeMimeType,
  isPictureDocumentMimeType,
} from '../../utils/mimeTypes';
import { parseGeoUri, scaleYDimension } from '../../utils/common';
import { Attachment, AttachmentBox, AttachmentContent, AttachmentHeader } from './attachment';
import { FileHeader, FileDownloadButton } from './FileHeader';

type MBadEncryptedProps = {
  reason?: string | null;
};

export function MBadEncrypted({ reason }: MBadEncryptedProps) {
  return (
    <Text>
      <MessageBadEncryptedContent reason={reason} />
    </Text>
  );
}

type RedactedContentProps = {
  reason?: string;
  cachedBody?: string;
  cachedMsgtype?: string;
};
export function RedactedContent({ reason, cachedBody, cachedMsgtype }: RedactedContentProps) {
  const label =
    cachedMsgtype && cachedMsgtype !== 'm.text'
      ? `[${cachedMsgtype.replace('m.', '')}] ${cachedBody ?? ''}`
      : cachedBody;
  return (
    <Box direction="Column" gap="100">
      {label && (
        <Text style={{ color: '#e53935', textDecoration: 'line-through', opacity: 0.8 }}>
          {label}
        </Text>
      )}
      <Text>
        <MessageDeletedContent reason={reason} />
      </Text>
    </Box>
  );
}

export function UnsupportedContent() {
  return (
    <Text>
      <MessageUnsupportedContent />
    </Text>
  );
}

export function BrokenContent() {
  return (
    <Text>
      <MessageBrokenContent />
    </Text>
  );
}

type RenderBodyProps = {
  body: string;
  customBody?: string;
};

/** URL → the spoiler reason (undefined when none given) for links inside spoiler spans. */
export type SpoileredUrls = Map<string, string | undefined>;

type TextBodyInfo = {
  trimmedBody: string;
  jumboEmoji: boolean;
  urls?: string[];
  spoileredUrls?: SpoileredUrls;
};
/**
 * Reply trimming, the jumbo-emoji test and the URL scan are regex passes over
 * the whole body; memoized on the body string so a re-render that does not
 * change the message content (receipts, echo status, reactions) skips them.
 * Returns `undefined` when the body is not a string.
 *
 * Only the formatted body knows which links sit inside spoiler spans; that
 * scan runs only when previews are wanted and the markup is present.
 */
const useTextBodyInfo = (
  body: unknown,
  formattedBody: unknown,
  withUrls: boolean
): TextBodyInfo | undefined =>
  useMemo(() => {
    if (typeof body !== 'string') return undefined;
    const trimmedBody = trimReplyFromBody(body);
    const urlsMatch = withUrls && trimmedBody.match(URL_REG);
    const urls = urlsMatch ? [...new Set(urlsMatch)] : undefined;
    // The quoted <mx-reply> is trimmed like the plain body, so a spoiler in
    // the message being replied to never marks the reply's own links.
    const spoileredUrls =
      urls && typeof formattedBody === 'string'
        ? getSpoileredUrls(trimReplyFromFormattedBody(formattedBody))
        : undefined;
    return {
      trimmedBody,
      // Words between colons are an emoji only where the formatted body has its picture.
      jumboEmoji:
        JUMBO_EMOJI_REG.test(trimmedBody) &&
        (!trimmedBody.includes(':') ||
          (typeof formattedBody === 'string' && formattedBody.includes('data-mx-emoticon'))),
      urls,
      spoileredUrls: spoileredUrls && spoileredUrls.size > 0 ? spoileredUrls : undefined,
    };
  }, [body, formattedBody, withUrls]);

type MTextProps = {
  edited?: boolean;
  content: Record<string, unknown>;
  renderBody: (props: RenderBodyProps) => ReactNode;
  renderUrlsPreview?: (urls: string[], spoileredUrls?: SpoileredUrls) => ReactNode;
  style?: CSSProperties;
};
export function MText({ edited, content, renderBody, renderUrlsPreview, style }: MTextProps) {
  const { body, formatted_body: customBody } = content;
  const bodyInfo = useTextBodyInfo(body, customBody, !!renderUrlsPreview);

  if (!bodyInfo) return <BrokenContent />;
  const { trimmedBody, jumboEmoji, urls, spoileredUrls } = bodyInfo;

  return (
    <>
      <MessageTextBody
        preWrap={typeof customBody !== 'string'}
        jumboEmoji={jumboEmoji}
        style={style}
      >
        {renderBody({
          body: trimmedBody,
          customBody: typeof customBody === 'string' ? customBody : undefined,
        })}
        {edited && <MessageEditedContent />}
      </MessageTextBody>
      {renderUrlsPreview && urls && urls.length > 0 && renderUrlsPreview(urls, spoileredUrls)}
    </>
  );
}

type MEmoteProps = {
  displayName: string;
  edited?: boolean;
  content: Record<string, unknown>;
  renderBody: (props: RenderBodyProps) => ReactNode;
  renderUrlsPreview?: (urls: string[], spoileredUrls?: SpoileredUrls) => ReactNode;
};
export function MEmote({
  displayName,
  edited,
  content,
  renderBody,
  renderUrlsPreview,
}: MEmoteProps) {
  const { body, formatted_body: customBody } = content;
  const bodyInfo = useTextBodyInfo(body, customBody, !!renderUrlsPreview);

  if (!bodyInfo) return <BrokenContent />;
  const { trimmedBody, jumboEmoji, urls, spoileredUrls } = bodyInfo;

  return (
    <>
      <MessageTextBody emote preWrap={typeof customBody !== 'string'} jumboEmoji={jumboEmoji}>
        <b data-emote-name>{`${displayName} `}</b>
        {renderBody({
          body: trimmedBody,
          customBody: typeof customBody === 'string' ? customBody : undefined,
        })}
        {edited && <MessageEditedContent />}
      </MessageTextBody>
      {renderUrlsPreview && urls && urls.length > 0 && renderUrlsPreview(urls, spoileredUrls)}
    </>
  );
}

type MNoticeProps = {
  edited?: boolean;
  content: Record<string, unknown>;
  renderBody: (props: RenderBodyProps) => ReactNode;
  renderUrlsPreview?: (urls: string[], spoileredUrls?: SpoileredUrls) => ReactNode;
};
export function MNotice({ edited, content, renderBody, renderUrlsPreview }: MNoticeProps) {
  const { body, formatted_body: customBody } = content;
  const bodyInfo = useTextBodyInfo(body, customBody, !!renderUrlsPreview);

  if (!bodyInfo) return <BrokenContent />;
  const { trimmedBody, jumboEmoji, urls, spoileredUrls } = bodyInfo;

  return (
    <>
      <MessageTextBody notice preWrap={typeof customBody !== 'string'} jumboEmoji={jumboEmoji}>
        {renderBody({
          body: trimmedBody,
          customBody: typeof customBody === 'string' ? customBody : undefined,
        })}
        {edited && <MessageEditedContent />}
      </MessageTextBody>
      {renderUrlsPreview && urls && urls.length > 0 && renderUrlsPreview(urls, spoileredUrls)}
    </>
  );
}

type RenderImageContentProps = {
  packMedia?: boolean;
  body: string;
  filename?: string;
  info?: IImageInfo & IThumbnailContent;
  mimeType?: string;
  url: string;
  encInfo?: IEncryptedFile;
  markedAsSpoiler?: boolean;
  spoilerReason?: string;
  /** Called when the file turns out to be no picture. */
  onNotAPicture?: () => void;
};
type MImageProps = {
  content: IImageContent;
  renderImageContent: (props: RenderImageContentProps) => ReactNode;
  outlined?: boolean;
};
export function MImage({ content, renderImageContent, outlined }: MImageProps) {
  const imgInfo = content?.info;
  const mxcUrl = content.file?.url ?? content.url;
  // The file its bytes showed to be no picture, whatever the message says.
  const [notAPicture, setNotAPicture] = useState<string>();
  if (typeof mxcUrl !== 'string') {
    return <BrokenContent />;
  }
  // An SVG is a document and not shown here: it is a file to download,
  // unless it came with a small picture of itself.
  const document =
    isPictureDocumentMimeType(imgInfo?.mimetype) &&
    !imgInfo?.thumbnail_file &&
    !imgInfo?.thumbnail_url;
  if (document || notAPicture === mxcUrl) {
    return (
      <MFile
        content={{ ...content, msgtype: 'm.file' }}
        renderFileContent={(props) => <DownloadFile {...props} />}
        outlined={outlined}
      />
    );
  }
  const height = scaleYDimension(imgInfo?.w || 300, 300, imgInfo?.h || 300);

  return (
    <Attachment outlined={outlined}>
      <AttachmentBox
        style={{
          height: toRem(height < 48 ? 48 : height),
        }}
      >
        {renderImageContent({
          onNotAPicture: () => setNotAPicture(mxcUrl),
          body: content.body || 'Image',
          filename: typeof content.filename === 'string' ? content.filename : undefined,
          info: imgInfo,
          mimeType: imgInfo?.mimetype,
          url: mxcUrl,
          encInfo: content.file,
          markedAsSpoiler: content[MATRIX_SPOILER_PROPERTY_NAME] === true,
          spoilerReason: content[MATRIX_SPOILER_REASON_PROPERTY_NAME],
        })}
      </AttachmentBox>
    </Attachment>
  );
}

type RenderVideoContentProps = {
  body: string;
  info: IVideoInfo & IThumbnailContent;
  mimeType: string;
  url: string;
  encInfo?: IEncryptedFile;
  markedAsSpoiler?: boolean;
  spoilerReason?: string;
};
type MVideoProps = {
  content: IVideoContent;
  renderAsFile: () => ReactNode;
  renderVideoContent: (props: RenderVideoContentProps) => ReactNode;
  outlined?: boolean;
};
export function MVideo({ content, renderAsFile, renderVideoContent, outlined }: MVideoProps) {
  const videoInfo = content?.info;
  const mxcUrl = content.file?.url ?? content.url;
  const safeMimeType = getBlobSafeMimeType(videoInfo?.mimetype ?? '');

  if (!videoInfo || !safeMimeType.startsWith('video') || typeof mxcUrl !== 'string') {
    if (mxcUrl) {
      return renderAsFile();
    }
    return <BrokenContent />;
  }

  const height = scaleYDimension(videoInfo.w || 300, 300, videoInfo.h || 300);

  const filename = content.filename ?? content.body ?? 'Video';

  return (
    <Attachment outlined={outlined}>
      <AttachmentHeader>
        <FileHeader
          body={filename}
          mimeType={safeMimeType}
          after={
            <FileDownloadButton
              filename={filename}
              url={mxcUrl}
              mimeType={safeMimeType}
              encInfo={content.file}
            />
          }
        />
      </AttachmentHeader>
      <AttachmentBox
        style={{
          height: toRem(height < 48 ? 48 : height),
        }}
      >
        {renderVideoContent({
          body: content.body || 'Video',
          info: videoInfo,
          mimeType: safeMimeType,
          url: mxcUrl,
          encInfo: content.file,
          markedAsSpoiler: content[MATRIX_SPOILER_PROPERTY_NAME] === true,
          spoilerReason: content[MATRIX_SPOILER_REASON_PROPERTY_NAME],
        })}
      </AttachmentBox>
    </Attachment>
  );
}

type RenderAudioContentProps = {
  info: IAudioInfo;
  mimeType: string;
  url: string;
  encInfo?: IEncryptedFile;
};
type MAudioProps = {
  content: IAudioContent;
  renderAsFile: () => ReactNode;
  renderAudioContent: (props: RenderAudioContentProps) => ReactNode;
  outlined?: boolean;
};
export function MAudio({ content, renderAsFile, renderAudioContent, outlined }: MAudioProps) {
  const audioInfo = content?.info;
  const mxcUrl = content.file?.url ?? content.url;
  const safeMimeType = getBlobSafeMimeType(audioInfo?.mimetype ?? '');

  if (!audioInfo || !safeMimeType.startsWith('audio') || typeof mxcUrl !== 'string') {
    if (mxcUrl) {
      return renderAsFile();
    }
    return <BrokenContent />;
  }

  const filename = content.filename ?? content.body ?? 'Audio';
  return (
    <Attachment outlined={outlined}>
      <AttachmentHeader>
        <FileHeader
          body={filename}
          mimeType={safeMimeType}
          after={
            <FileDownloadButton
              filename={filename}
              url={mxcUrl}
              mimeType={safeMimeType}
              encInfo={content.file}
            />
          }
        />
      </AttachmentHeader>
      <AttachmentBox>
        <AttachmentContent>
          {renderAudioContent({
            info: audioInfo,
            mimeType: safeMimeType,
            url: mxcUrl,
            encInfo: content.file,
          })}
        </AttachmentContent>
      </AttachmentBox>
    </Attachment>
  );
}

type RenderFileContentProps = {
  body: string;
  info: IFileInfo & IThumbnailContent;
  mimeType: string;
  url: string;
  encInfo?: IEncryptedFile;
};
type MFileProps = {
  content: IFileContent;
  renderFileContent: (props: RenderFileContentProps) => ReactNode;
  outlined?: boolean;
};
export function MFile({ content, renderFileContent, outlined }: MFileProps) {
  const fileInfo = content?.info;
  const mxcUrl = content.file?.url ?? content.url;

  if (typeof mxcUrl !== 'string') {
    return <BrokenContent />;
  }

  return (
    <Attachment outlined={outlined}>
      <AttachmentHeader>
        <FileHeader
          body={content.filename ?? content.body ?? 'Unnamed File'}
          mimeType={fileInfo?.mimetype ?? FALLBACK_MIMETYPE}
        />
      </AttachmentHeader>
      <AttachmentBox>
        <AttachmentContent>
          {renderFileContent({
            body: content.filename ?? content.body ?? 'File',
            info: fileInfo ?? {},
            mimeType: fileInfo?.mimetype ?? FALLBACK_MIMETYPE,
            url: mxcUrl,
            encInfo: content.file,
          })}
        </AttachmentContent>
      </AttachmentBox>
    </Attachment>
  );
}

type MLocationProps = {
  content: Record<string, unknown>;
};
export function MLocation({ content }: MLocationProps) {
  const geoUri = content.geo_uri;
  if (typeof geoUri !== 'string') return <BrokenContent />;
  const location = parseGeoUri(geoUri);
  if (!location) return <BrokenContent />;

  return (
    <Box direction="Column" alignItems="Start" gap="100">
      <Text size="T400">{geoUri}</Text>
      <Chip
        as="a"
        size="400"
        href={`https://www.openstreetmap.org/?mlat=${location.latitude}&mlon=${location.longitude}#map=16/${location.latitude}/${location.longitude}`}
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

type MStickerProps = {
  content: IImageContent;
  renderImageContent: (props: RenderImageContentProps) => ReactNode;
};
export function MSticker({ content, renderImageContent }: MStickerProps) {
  const imgInfo = content?.info;
  const mxcUrl = content.file?.url ?? content.url;
  if (typeof mxcUrl !== 'string') {
    return <MessageBrokenContent />;
  }
  const height = scaleYDimension(imgInfo?.w || 152, 152, imgInfo?.h || 152);

  return (
    <AttachmentBox
      style={{
        height: toRem(height < 48 ? 48 : height),
        width: toRem(152),
      }}
    >
      {renderImageContent({
        packMedia: true,
        body: content.body || 'Sticker',
        info: imgInfo,
        mimeType: imgInfo?.mimetype,
        url: mxcUrl,
        encInfo: content.file,
        markedAsSpoiler: content[MATRIX_SPOILER_PROPERTY_NAME] === true,
        spoilerReason: content[MATRIX_SPOILER_REASON_PROPERTY_NAME],
      })}
    </AttachmentBox>
  );
}
