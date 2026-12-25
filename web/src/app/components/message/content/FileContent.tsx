import React, { ReactNode, useCallback, useState } from 'react';
import { Box, Button, Icon, IconButton, Icons, Spinner, Text } from 'folds';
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
import { FALLBACK_MIMETYPE } from '../../../utils/mimeTypes';
import { textFileLanguage } from '../../../utils/textFiles';
import { Announced } from '../../Announced';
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

/** What a file is opened with and named by where it is saved. */
export const savedAs = ({ body, url, encInfo }: MessageFile) => ({
  body,
  nameUrl: url,
  stableId: mediaStableId(encInfo, url),
  encInfo,
});

/** A number of a message, or nothing where that is none. */
export const numberOr = (value: unknown): number | undefined =>
  typeof value === 'number' ? value : undefined;

/** Saves the file of a message; how that goes is told above the composer. */
const useSaveFile = (file: MessageFile) => {
  const media = useShownMediaUrls(useMediaClient());
  const startDownload = useMediaDownload();
  return (size?: number) => {
    const src = media.mxcUrlToHttp(file.url) ?? '';
    startDownload({ ...savedAs(file), src, kind: 'file', mimeType: file.mimeType, size });
  };
};

/** The button that saves a file, with its size where that is known. */
export function DownloadFile({ info, ...file }: MessageFile & { info?: IFileInfo }) {
  const save = useSaveFile(file);
  const size = numberOr(info?.size);
  return (
    <Button
      variant="Secondary"
      fill="Soft"
      radii="300"
      size="400"
      onClick={() => save(size)}
      before={<Icon size="100" src={Icons.Download} filled />}
    >
      <Text size="B400" truncate>
        {size !== undefined && size > 0 ? `Download (${bytesToSize(size)})` : 'Download'}
      </Text>
    </Button>
  );
}

/** The same without words, beside the name of a film or a sound. */
export function DownloadIconButton(file: MessageFile) {
  const save = useSaveFile(file);
  return (
    <IconButton
      variant="SurfaceVariant"
      size="300"
      radii="300"
      aria-label="Download"
      onClick={() => save()}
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

  const isLoaded = loading.status === AsyncStatus.Success;
  const isBusy = loading.status === AsyncStatus.Loading;
  const isFailed = loading.status === AsyncStatus.Error;
  const look = isFailed
    ? ({ variant: 'Critical', fill: 'Soft', outlined: true } as const)
    : ({ variant: 'Secondary', fill: 'Solid', outlined: false } as const);

  const press = async () => {
    if (isBusy) return;
    try {
      if (!isLoaded) await load();
      setOpen(true);
    } catch {
      // The button says so.
    }
  };

  if (isFailed && loading.error instanceof MediaTooLargeError) {
    return (
      <Button variant="Secondary" fill="Soft" radii="300" size="400" disabled>
        <Text size="B400" truncate>
          Too large to preview
        </Text>
      </Button>
    );
  }
  return (
    <>
      {open && isLoaded && (
        <AttachmentViewerOverlay open requestClose={close} openerHandlesBack>
          {children(loading.data, close)}
        </AttachmentViewerOverlay>
      )}
      <Button
        {...look}
        radii="300"
        size="400"
        onClick={press}
        // Never `disabled`: it keeps the focus, for the key that tries again.
        aria-disabled={isBusy}
        before={
          isBusy ? (
            <Spinner variant="Secondary" fill="Solid" size="100" />
          ) : (
            <Icon size="100" src={isFailed ? Icons.Warning : Icons.ArrowRight} filled />
          )
        }
      >
        <Text size="B400" truncate>
          {label}
        </Text>
      </Button>
      <Announced>
        {isFailed && (
          <Text className={css.FileError} size="T200">
            Couldn’t load the file.
          </Text>
        )}
      </Announced>
    </>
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

type ReadPdfFileProps = MessageFile & {
  renderViewer: (props: PdfViewerProps) => ReactNode;
};

export function ReadPdfFile({ renderViewer, ...file }: ReadPdfFileProps) {
  return (
    <OpenFile file={file} label="Open PDF" read={savedForm}>
      {(bytes, close) =>
        renderViewer({ name: shownFileName(file.body), file: bytes, requestClose: close })
      }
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
  mimeType = '',
  renderAsPdfFile,
  renderAsTextFile,
  children,
}: FileContentProps) {
  return (
    <Box direction="Column" gap="300">
      {textFileLanguage(body, mimeType) !== undefined && renderAsTextFile()}
      {mimeType === 'application/pdf' && renderAsPdfFile()}
      {children}
    </Box>
  );
}
