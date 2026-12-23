import React, { ReactNode, useMemo } from 'react';
import type { HTMLReactParserOptions } from 'html-react-parser';
import type { Opts as LinkifyOpts } from 'linkifyjs';
import { config } from 'folds';
import type {
  IAudioContent,
  IFileContent,
  IImageContent,
  IVideoContent,
} from '../../types/matrix/common';
import { previewedUrls } from '../utils/previewedUrls';
import { NotificationTextProvider } from './NotificationText';
import { PdfViewer } from './Pdf-viewer';
import { ImageViewer } from './image-viewer';
import { Image, MediaControl, Video } from './media';
import {
  AudioContent,
  DownloadFile,
  FileContent,
  ImageContent,
  ImageContentProps,
  MAudio,
  MBadEncrypted,
  MEmote,
  MFile,
  MImage,
  MLocation,
  MNotice,
  MText,
  MVideo,
  ReadPdfFile,
  ReadTextFile,
  SpoileredUrls,
  ThumbnailContent,
  UnsupportedContent,
  VideoContent,
} from './message';
import { RenderBody } from './message/RenderBody';
import { TextViewer } from './text-viewer';
import { UrlPreviewCard, UrlPreviewHolder } from './url-preview';

const HTML_FORMAT = 'org.matrix.custom.html';
/** A longer video starts only when it is asked to. */
const MAX_AUTOPLAY_MS = 15_000;

type Content = Record<string, unknown>;

/** The content without formatted text that is in another format than the one Dirac reads. */
const withKnownFormat = (content: Content): Content => {
  const { format } = content;
  if (format === undefined || format === null || format === HTML_FORMAT) return content;
  const { formatted_body: other, ...rest } = content;
  return other === undefined ? content : rest;
};

type MessageContentProps = {
  roomId: string;
  displayName: string;
  senderId: string;
  msgType: string;
  ts: number;
  edited?: boolean;
  getContent: <T>() => T;
  mediaAutoLoad?: boolean;
  urlPreview?: boolean;
  htmlReactParserOptions: HTMLReactParserOptions;
  linkifyOpts: LinkifyOpts;
  highlightRegex?: RegExp;
  outlineAttachment?: boolean;
  onImageViewerRequest?: (alt: string) => void;
  imageThumbnailPreference?: ImageContentProps['thumbnailPreference'];
  showDeveloperTools?: boolean;
};

/** What a message says or holds, by its kind. */
export function MessageContent({
  displayName,
  senderId,
  msgType,
  ts,
  edited,
  getContent,
  mediaAutoLoad,
  urlPreview,
  htmlReactParserOptions,
  linkifyOpts,
  highlightRegex,
  outlineAttachment,
  onImageViewerRequest,
  imageThumbnailPreference,
  showDeveloperTools,
}: MessageContentProps) {
  const given = getContent<Content>();
  const content = useMemo(() => withKnownFormat(given), [given]);

  const textProps = {
    content,
    edited,
    renderBody: (props: { body: string; customBody?: string }) => (
      <RenderBody
        {...props}
        htmlReactParserOptions={htmlReactParserOptions}
        linkifyOpts={linkifyOpts}
        highlightRegex={highlightRegex}
      />
    ),
    renderUrlsPreview: urlPreview
      ? (urls: string[], spoileredUrls?: SpoileredUrls) => {
          const shown = previewedUrls(urls);
          if (shown.length === 0) return null;
          return (
            <UrlPreviewHolder>
              {shown.map((url) => (
                <UrlPreviewCard
                  key={url}
                  url={url}
                  ts={ts}
                  senderId={senderId}
                  mediaAutoLoad={mediaAutoLoad}
                  markedAsSpoiler={spoileredUrls?.has(url)}
                  spoilerReason={spoileredUrls?.get(url)}
                />
              ))}
            </UrlPreviewHolder>
          );
        }
      : undefined,
  };

  /** Media with the words that came with it, if any. */
  const withCaption = (media: ReactNode): ReactNode => {
    const { filename, body } = content;
    const captioned =
      typeof filename === 'string' && typeof body === 'string' && body !== '' && body !== filename;
    return (
      <>
        {media}
        {captioned && <MText {...textProps} style={{ marginTop: config.space.S200 }} />}
      </>
    );
  };

  const file = () => (
    <MFile
      content={content as IFileContent}
      outlined={outlineAttachment}
      renderFileContent={({ body, mimeType, info, encInfo, url }) => {
        const source = { body, mimeType, url, encInfo };
        return (
          <FileContent
            body={body}
            mimeType={mimeType}
            renderAsTextFile={() => (
              <ReadTextFile {...source} renderViewer={(props) => <TextViewer {...props} />} />
            )}
            renderAsPdfFile={() => (
              <ReadPdfFile {...source} renderViewer={(props) => <PdfViewer {...props} />} />
            )}
          >
            <DownloadFile {...source} info={info} />
          </FileContent>
        );
      }}
    />
  );

  switch (msgType) {
    case 'm.text':
      return <MText {...textProps} />;
    case 'm.emote':
      return <MEmote {...textProps} displayName={displayName} />;
    case 'm.notice':
      return <MNotice {...textProps} />;
    case 'm.image':
      return withCaption(
        <MImage
          content={content as IImageContent}
          outlined={outlineAttachment}
          renderImageContent={(props) => (
            <ImageContent
              {...props}
              autoPlay={mediaAutoLoad}
              senderId={senderId}
              onImageViewerRequest={onImageViewerRequest}
              thumbnailPreference={imageThumbnailPreference}
              showDeveloperTools={showDeveloperTools}
              renderImage={(image) => <Image {...image} />}
              renderViewer={(viewer) => <ImageViewer {...viewer} />}
            />
          )}
        />
      );
    case 'm.video':
      return withCaption(
        <MVideo
          content={content as IVideoContent}
          outlined={outlineAttachment}
          renderAsFile={file}
          renderVideoContent={({ info, ...props }) => (
            <VideoContent
              {...props}
              info={info}
              senderId={senderId}
              autoPlay={
                mediaAutoLoad &&
                typeof info.duration === 'number' &&
                info.duration <= MAX_AUTOPLAY_MS
              }
              renderThumbnail={
                mediaAutoLoad
                  ? () => (
                      <ThumbnailContent
                        info={info}
                        renderImage={(src) => (
                          <Image alt={props.body} title={props.body} src={src} />
                        )}
                      />
                    )
                  : undefined
              }
              renderVideo={(video) => <Video {...video} />}
            />
          )}
        />
      );
    case 'm.audio':
      return withCaption(
        <MAudio
          content={content as IAudioContent}
          outlined={outlineAttachment}
          renderAsFile={file}
          renderAudioContent={(props) => (
            <AudioContent
              {...props}
              renderMediaControl={(control) => <MediaControl {...control} />}
            />
          )}
        />
      );
    case 'm.file':
      return withCaption(file());
    case 'm.location':
      return <MLocation content={content} />;
    case 'm.bad.encrypted':
      return <MBadEncrypted />;
    default:
      return <UnsupportedContent />;
  }
}

/** The same with the user's name and keywords marked in it. */
export function RenderMessageContent(props: MessageContentProps) {
  const { roomId, senderId } = props;
  return (
    <NotificationTextProvider roomId={roomId} senderId={senderId}>
      <MessageContent {...props} />
    </NotificationTextProvider>
  );
}
