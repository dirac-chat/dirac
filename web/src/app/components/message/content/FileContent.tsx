import React, { ReactNode, useCallback, useState } from 'react';
import { Box, Button, Icon, IconButton, Icons, Spinner, Text, config } from 'folds';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import type { IFileInfo } from '../../../../types/matrix/common';
import { useMediaClient } from '../../../hooks/useMediaClient';
import { useShownMediaUrls } from '../../../hooks/useMediaShownFor';
import { useMediaDownload } from '../../../hooks/useMediaDownload';
import { useModalHistoryClose } from '../../../hooks/useModalHistoryClose';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { bytesToSize } from '../../../utils/common';
import { downloadDecryptedMedia, downloadMedia } from '../../../utils/matrix';
import { mediaStableId, shownFileName } from '../../../utils/downloadName';
import { MediaTooLargeError } from '../../../utils/media/mediaClient';
import { receivedBlob } from '../../../utils/media/receivedMedia';
import { useObjectUrl } from '../../../utils/media/objectUrls';
import { FALLBACK_MIMETYPE, normalizeMimeType } from '../../../utils/mimeTypes';
import { textFileLanguage } from '../../../utils/textFiles';
import { AttachmentViewerOverlay } from '../../attachment-viewer';
import type { PdfViewerProps } from '../../Pdf-viewer';
import type { TextViewerProps } from '../../text-viewer';
import * as css from './style.css';

/** A file as its message names it. */
export type MessageFile = {
  /** Its name. */
  body: string;
  url: string;
  mimeType?: string;
  encInfo?: EncryptedAttachmentInfo;
};

/** Saves the file of a message. */
const useSaveFile = ({ body, url, mimeType, encInfo }: MessageFile) => {
  const media = useShownMediaUrls(useMediaClient());
  const startDownload = useMediaDownload();
  return (size?: unknown, at?: string) =>
    startDownload({
      // What was read already is not asked for again.
      src: at ?? media.mxcUrlToHttp(url),
      encInfo: at ? undefined : encInfo,
      mimeType,
      body,
      stableId: mediaStableId(encInfo, url),
      nameUrl: url,
      kind: 'file',
      size: typeof size === 'number' ? size : undefined,
    });
};

type DownloadFileProps = MessageFile & { info?: IFileInfo };

/** The button that saves a file, with its size where that is known. */
export function DownloadFile({ info, ...file }: DownloadFileProps) {
  const save = useSaveFile(file);
  const size = info?.size;
  const told = typeof size === 'number' && size > 0 ? ` (${bytesToSize(size)})` : '';
  return (
    <Button
      variant="Secondary"
      fill="Soft"
      radii="300"
      size="400"
      style={{ maxWidth: '100%' }}
      onClick={() => save(size)}
      before={<Icon size="100" src={Icons.Download} filled />}
    >
      <Text size="B400" truncate>{`Download${told}`}</Text>
    </Button>
  );
}

/** The same without words, beside the name of a film or a sound. */
export function DownloadIconButton({ info, ...file }: DownloadFileProps) {
  const save = useSaveFile(file);
  return (
    <IconButton
      variant="SurfaceVariant"
      size="300"
      radii="300"
      aria-label="Download"
      onClick={() => save(info?.size)}
    >
      <Icon size="100" src={Icons.Download} />
    </IconButton>
  );
}

type OpenFileProps<T> = {
  file: MessageFile;
  label: string;
  /** What the viewer needs of the file. */
  read: (file: Blob) => T | Promise<T>;
  children: (content: T, close: () => void) => ReactNode;
};

/** The button that opens a file here, and the viewer it opens in. */
function OpenFile<T>({ file, label, read, children }: OpenFileProps<T>) {
  const { url, mimeType, encInfo } = file;
  const mx = useMediaClient();
  const media = useShownMediaUrls(mx);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  useModalHistoryClose('file-viewer', close, open);

  const [loading, load] = useAsyncCallback<T, unknown, []>(
    useCallback(async () => {
      const src = media.mxcUrlToHttp(url);
      if (!src) throw new Error('Invalid media URL');
      const token = mx.getAccessToken();
      return read(
        encInfo
          ? await downloadDecryptedMedia(src, mimeType ?? FALLBACK_MIMETYPE, encInfo, token)
          : await downloadMedia(src, token)
      );
    }, [mx, media, url, mimeType, encInfo, read])
  );
  const busy = loading.status === AsyncStatus.Loading;
  const failed = loading.status === AsyncStatus.Error;

  const press = () => {
    if (busy) return;
    if (loading.status === AsyncStatus.Success) setOpen(true);
    else
      load().then(
        () => setOpen(true),
        () => undefined
      );
  };

  return (
    <Box direction="Column">
      {open && loading.status === AsyncStatus.Success && (
        <AttachmentViewerOverlay open requestClose={close} openerHandlesBack>
          {children(loading.data, close)}
        </AttachmentViewerOverlay>
      )}
      <Button
        variant={failed ? 'Critical' : 'Secondary'}
        fill={failed ? 'Soft' : 'Solid'}
        outlined={failed}
        radii="300"
        size="400"
        onClick={press}
        // Never `disabled`: it keeps the focus, for the key that tries again.
        aria-disabled={busy || undefined}
        before={
          busy ? (
            <Spinner variant="Secondary" fill="Solid" size="100" />
          ) : (
            <Icon size="100" src={failed ? Icons.Warning : Icons.ArrowRight} filled />
          )
        }
      >
        <Text size="B400" truncate>
          {label}
        </Text>
      </Button>
      <div role="status">
        {failed && (
          <Text className={css.FileError} size="T200" style={{ marginTop: config.space.S100 }}>
            {loading.error instanceof MediaTooLargeError
              ? 'Too large to preview'
              : 'Failed to load file!'}
          </Text>
        )}
      </div>
    </Box>
  );
}

const textOf = (file: Blob) => file.text();

type ReadTextFileProps = MessageFile & {
  renderViewer: (props: TextViewerProps) => ReactNode;
};

export function ReadTextFile({ renderViewer, ...file }: ReadTextFileProps) {
  const { body, mimeType } = file;
  return (
    <OpenFile file={file} label="Open File" read={textOf}>
      {(text, close) =>
        renderViewer({
          name: shownFileName(body),
          text,
          langName: textFileLanguage(body, mimeType ?? '') ?? '',
          requestClose: close,
        })
      }
    </OpenFile>
  );
}

const savedForm = (file: Blob) => receivedBlob(file, 'download');

function PdfOf({
  file,
  bytes,
  requestClose,
  renderViewer,
}: {
  file: MessageFile;
  bytes: Blob;
  requestClose: () => void;
  renderViewer: (props: PdfViewerProps) => ReactNode;
}) {
  const at = useObjectUrl(bytes);
  const save = useSaveFile(file);
  return renderViewer({
    name: shownFileName(file.body),
    file: bytes,
    onDownload: () => save(bytes.size, at),
    requestClose,
  });
}

type ReadPdfFileProps = MessageFile & {
  renderViewer: (props: PdfViewerProps) => ReactNode;
};

export function ReadPdfFile({ renderViewer, ...file }: ReadPdfFileProps) {
  return (
    <OpenFile file={file} label="Open PDF" read={savedForm}>
      {(bytes, close) => (
        <PdfOf file={file} bytes={bytes} requestClose={close} renderViewer={renderViewer} />
      )}
    </OpenFile>
  );
}

type FileContentProps = {
  body: string;
  mimeType?: string;
  renderAsPdfFile: () => ReactNode;
  renderAsTextFile: () => ReactNode;
  children: ReactNode;
};

/** What can be done with a file: read here where that can be, and saved. */
export function FileContent({
  body,
  mimeType,
  renderAsPdfFile,
  renderAsTextFile,
  children,
}: FileContentProps) {
  const isPdf = normalizeMimeType(mimeType) === 'application/pdf';
  return (
    <Box direction="Column" gap="200">
      {isPdf && renderAsPdfFile()}
      {!isPdf && textFileLanguage(body, mimeType ?? '') !== undefined && renderAsTextFile()}
      {children}
    </Box>
  );
}
