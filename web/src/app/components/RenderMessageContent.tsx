import React from 'react';
import { HTMLReactParserOptions } from 'html-react-parser';
import { Opts } from 'linkifyjs';
import { config } from 'folds';
import {
  AudioContent,
  DownloadFile,
  FileContent,
  ImageContent,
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
  RenderBody,
  ThumbnailContent,
  UnsupportedContent,
  VideoContent,
  ImageThumbnailPreference,
  SpoileredUrls,
} from './message';
import { UrlPreviewCard, UrlPreviewHolder } from './url-preview';
import { Image, MediaControl, Video } from './media';
import { ImageViewer } from './image-viewer';
import { PdfViewer } from './Pdf-viewer';
import { TextViewer } from './text-viewer';
import { previewedUrls } from '../utils/previewedUrls';
import { IImageContent } from '../../types/matrix/common';
import { NotificationTextProvider } from './NotificationText';

type RenderMessageContentProps = {
  roomId: string;
  displayName: string;
  /** The name does not tell who it is: the ID goes beside it. */
  nameShared?: boolean;
  senderId?: string;
  msgType: string;
  ts: number;
  edited?: boolean;
  decryptionFailureReason?: string | null;
  getContent: <T>() => T;
  mediaAutoLoad?: boolean;
  urlPreview?: boolean;
  highlightRegex?: RegExp;
  htmlReactParserOptions: HTMLReactParserOptions;
  linkifyOpts: Opts;
  outlineAttachment?: boolean;
  onImageViewerOpen?: (src: string, alt: string) => void;
  onImageViewerRequest?: (alt: string) => void;
  imageThumbnailPreference?: ImageThumbnailPreference;
  showDeveloperTools?: boolean;
};

const VIDEO_AUTOPLAY_LIMIT_MS = 16_000;

const MsgType = {
  Text: 'm.text',
  Emote: 'm.emote',
  Notice: 'm.notice',
  Image: 'm.image',
  Video: 'm.video',
  Audio: 'm.audio',
  File: 'm.file',
  Location: 'm.location',
} as const;

/**
 * Renders the content of a message by its `msgtype`. Keyword highlighting
 * inside the text comes from a `NotificationTextProvider` above, when there
 * is one.
 */
export function MessageContent({
  displayName,
  nameShared,
  senderId,
  msgType,
  ts,
  edited,
  decryptionFailureReason,
  getContent,
  mediaAutoLoad,
  urlPreview,
  highlightRegex,
  htmlReactParserOptions,
  linkifyOpts,
  outlineAttachment,
  onImageViewerOpen,
  onImageViewerRequest,
  imageThumbnailPreference,
  showDeveloperTools,
}: RenderMessageContentProps) {
  const renderUrlsPreview = (urls: string[], spoileredUrls?: SpoileredUrls) => {
    const previewed = previewedUrls(urls);
    if (previewed.length === 0) return undefined;
    return (
      <UrlPreviewHolder data-copy="skip" data-testid="url-previews">
        {previewed.map((url) => (
          <UrlPreviewCard
            key={url}
            url={url}
            ts={ts}
            senderId={senderId}
            mediaAutoLoad={mediaAutoLoad}
            // A link inside a spoiler span: the whole card is a spoiler, same
            // handling as a spoilered attachment.
            markedAsSpoiler={spoileredUrls?.has(url)}
            spoilerReason={spoileredUrls?.get(url)}
          />
        ))}
      </UrlPreviewHolder>
    );
  };
  const renderCaption = () => {
    const content: IImageContent = getContent();
    if (content.filename && content.filename !== content.body) {
      return (
        <MText
          style={{ marginTop: config.space.S200 }}
          edited={edited}
          content={content}
          renderBody={(props) => (
            <RenderBody
              {...props}
              highlightRegex={highlightRegex}
              htmlReactParserOptions={htmlReactParserOptions}
              linkifyOpts={linkifyOpts}
            />
          )}
          renderUrlsPreview={urlPreview ? renderUrlsPreview : undefined}
        />
      );
    }
    return null;
  };
  const shouldAutoPlayVideo = (duration?: number): boolean =>
    !!mediaAutoLoad && typeof duration === 'number' && duration < VIDEO_AUTOPLAY_LIMIT_MS;

  const renderFile = () => (
    <>
      <MFile
        content={getContent()}
        renderFileContent={({ body, mimeType, info, encInfo, url }) => (
          <FileContent
            body={body}
            mimeType={mimeType}
            renderAsPdfFile={() => (
              <ReadPdfFile
                body={body}
                mimeType={mimeType}
                url={url}
                encInfo={encInfo}
                renderViewer={(p) => <PdfViewer {...p} />}
              />
            )}
            renderAsTextFile={() => (
              <ReadTextFile
                body={body}
                mimeType={mimeType}
                url={url}
                encInfo={encInfo}
                renderViewer={(p) => <TextViewer {...p} />}
              />
            )}
          >
            <DownloadFile body={body} mimeType={mimeType} url={url} encInfo={encInfo} info={info} />
          </FileContent>
        )}
        outlined={outlineAttachment}
      />
      {renderCaption()}
    </>
  );

  if (msgType === MsgType.Text) {
    return (
      <MText
        edited={edited}
        content={getContent()}
        renderBody={(props) => (
          <RenderBody
            {...props}
            highlightRegex={highlightRegex}
            htmlReactParserOptions={htmlReactParserOptions}
            linkifyOpts={linkifyOpts}
          />
        )}
        renderUrlsPreview={urlPreview ? renderUrlsPreview : undefined}
      />
    );
  }

  if (msgType === MsgType.Emote) {
    return (
      <MEmote
        displayName={displayName}
        userId={nameShared ? senderId : undefined}
        edited={edited}
        content={getContent()}
        renderBody={(props) => (
          <RenderBody
            {...props}
            highlightRegex={highlightRegex}
            htmlReactParserOptions={htmlReactParserOptions}
            linkifyOpts={linkifyOpts}
          />
        )}
        renderUrlsPreview={urlPreview ? renderUrlsPreview : undefined}
      />
    );
  }

  if (msgType === MsgType.Notice) {
    return (
      <MNotice
        edited={edited}
        content={getContent()}
        renderBody={(props) => (
          <RenderBody
            {...props}
            highlightRegex={highlightRegex}
            htmlReactParserOptions={htmlReactParserOptions}
            linkifyOpts={linkifyOpts}
          />
        )}
        renderUrlsPreview={urlPreview ? renderUrlsPreview : undefined}
      />
    );
  }

  if (msgType === MsgType.Image) {
    return (
      <>
        <MImage
          content={getContent()}
          renderImageContent={(props) => (
            <ImageContent
              {...props}
              autoPlay={mediaAutoLoad}
              senderId={senderId}
              onImageViewerOpen={onImageViewerOpen}
              onImageViewerRequest={onImageViewerRequest}
              thumbnailPreference={imageThumbnailPreference}
              showDeveloperTools={showDeveloperTools}
              renderImage={(p) => <Image {...p} />}
              renderViewer={(p) => <ImageViewer {...p} />}
            />
          )}
          outlined={outlineAttachment}
        />
        {renderCaption()}
      </>
    );
  }

  if (msgType === MsgType.Video) {
    return (
      <>
        <MVideo
          content={getContent()}
          renderAsFile={renderFile}
          renderVideoContent={({ body, info, ...props }) => (
            <VideoContent
              body={body}
              info={info}
              autoPlay={shouldAutoPlayVideo(info.duration)}
              senderId={senderId}
              {...props}
              renderThumbnail={
                mediaAutoLoad
                  ? () => (
                      <ThumbnailContent
                        info={info}
                        renderImage={(src) => (
                          <Image alt={body} title={body} src={src} loading="lazy" />
                        )}
                      />
                    )
                  : undefined
              }
              renderVideo={(p) => <Video {...p} />}
            />
          )}
          outlined={outlineAttachment}
        />
        {renderCaption()}
      </>
    );
  }

  if (msgType === MsgType.Audio) {
    return (
      <>
        <MAudio
          content={getContent()}
          renderAsFile={renderFile}
          renderAudioContent={(props) => (
            <AudioContent {...props} renderMediaControl={(p) => <MediaControl {...p} />} />
          )}
          outlined={outlineAttachment}
        />
        {renderCaption()}
      </>
    );
  }

  if (msgType === MsgType.File) {
    return renderFile();
  }

  if (msgType === MsgType.Location) {
    return <MLocation content={getContent()} />;
  }

  if (msgType === 'm.bad.encrypted') {
    return <MBadEncrypted reason={decryptionFailureReason} />;
  }

  return <UnsupportedContent />;
}

export function RenderMessageContent({ roomId, senderId, ...props }: RenderMessageContentProps) {
  return (
    <NotificationTextProvider roomId={roomId} senderId={senderId}>
      <MessageContent {...props} roomId={roomId} senderId={senderId} />
    </NotificationTextProvider>
  );
}
