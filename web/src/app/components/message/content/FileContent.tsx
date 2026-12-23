import React, { ReactNode, useCallback, useState } from 'react';
import { Box, Button, Icon, Icons, Spinner, Text, Tooltip, TooltipProvider, as } from 'folds';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { IFileInfo } from '../../../../types/matrix/common';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useObjectUrl } from '../../../utils/media/objectUrls';
import { receivedBlob } from '../../../utils/media/receivedMedia';
import { useShownMediaUrls } from '../../../hooks/useMediaShownFor';
import { useMediaClient } from '../../../hooks/useMediaClient';
import { bytesToSize } from '../../../utils/common';
import {
  READABLE_EXT_TO_MIME_TYPE,
  READABLE_TEXT_MIME_TYPES,
  getFileNameExt,
  mimeTypeToExt,
} from '../../../utils/mimeTypes';
import {
  MediaTooLargeError,
  downloadDecryptedMedia,
  downloadMedia,
  mxcUrlToHttp,
} from '../../../utils/matrix';
import { useMediaAuthentication } from '../../../hooks/useMediaAuthentication';
import { AttachmentViewerOverlay } from '../../attachment-viewer';
import { mediaStableId, shownFileName } from '../../../utils/downloadName';
import { useMediaDownload } from '../../../hooks/useMediaDownload';
import { useModalHistoryClose } from '../../../hooks/useModalHistoryClose';

/** For a file too large to read in the page: it can only be downloaded. */
const renderTooLarge = () => (
  <Button variant="Secondary" fill="Soft" radii="300" size="400" disabled>
    <Text size="B400" truncate>
      Too large to preview
    </Text>
  </Button>
);

const renderErrorButton = (retry: () => void, text: string) => (
  <TooltipProvider
    tooltip={
      <Tooltip variant="Critical">
        <Text>Failed to load file!</Text>
      </Tooltip>
    }
    position="Top"
    align="Center"
  >
    {(triggerRef) => (
      <Button
        ref={triggerRef}
        size="400"
        variant="Critical"
        fill="Soft"
        outlined
        radii="300"
        onClick={retry}
        before={<Icon size="100" src={Icons.Warning} filled />}
      >
        <Text size="B400" truncate>
          {text}
        </Text>
      </Button>
    )}
  </TooltipProvider>
);

const renderFailure = (error: unknown, retry: () => void, text: string) =>
  error instanceof MediaTooLargeError ? renderTooLarge() : renderErrorButton(retry, text);

type RenderTextViewerProps = {
  name: string;
  text: string;
  langName: string;
  requestClose: () => void;
};
type ReadTextFileProps = {
  body: string;
  mimeType: string;
  url: string;
  encInfo?: EncryptedAttachmentInfo;
  renderViewer: (props: RenderTextViewerProps) => ReactNode;
};
export function ReadTextFile({ body, mimeType, url, encInfo, renderViewer }: ReadTextFileProps) {
  const mx = useMediaClient();
  const shownUrls = useShownMediaUrls(mx);
  const useAuthentication = useMediaAuthentication();
  const [textViewer, setTextViewer] = useState(false);
  useModalHistoryClose('text-file-viewer', () => setTextViewer(false), textViewer);

  const [textState, loadText] = useAsyncCallback(
    useCallback(async () => {
      const mediaUrl = mxcUrlToHttp(shownUrls, url, useAuthentication);
      if (!mediaUrl) throw new Error('Invalid media URL');
      const fileContent = encInfo
        ? await downloadDecryptedMedia(mediaUrl, mimeType, encInfo, mx.getAccessToken())
        : await downloadMedia(mediaUrl, mx.getAccessToken());

      const text = fileContent.text();
      setTextViewer(true);
      return text;
    }, [mx, shownUrls, useAuthentication, mimeType, encInfo, url])
  );

  return (
    <>
      {textState.status === AsyncStatus.Success && (
        <AttachmentViewerOverlay
          open={textViewer}
          requestClose={() => setTextViewer(false)}
          openerHandlesBack
        >
          {renderViewer({
            name: shownFileName(body),
            text: textState.data,
            langName: READABLE_TEXT_MIME_TYPES.includes(mimeType)
              ? mimeTypeToExt(mimeType)
              : mimeTypeToExt(READABLE_EXT_TO_MIME_TYPE[getFileNameExt(body)] ?? mimeType),
            requestClose: () => setTextViewer(false),
          })}
        </AttachmentViewerOverlay>
      )}
      {textState.status === AsyncStatus.Error ? (
        renderFailure(textState.error, loadText, 'Open File')
      ) : (
        <Button
          variant="Secondary"
          fill="Solid"
          radii="300"
          size="400"
          onClick={() =>
            textState.status === AsyncStatus.Success ? setTextViewer(true) : loadText()
          }
          disabled={textState.status === AsyncStatus.Loading}
          before={
            textState.status === AsyncStatus.Loading ? (
              <Spinner fill="Solid" size="100" variant="Secondary" />
            ) : (
              <Icon size="100" src={Icons.ArrowRight} filled />
            )
          }
        >
          <Text size="B400" truncate>
            Open File
          </Text>
        </Button>
      )}
    </>
  );
}

type RenderPdfViewerProps = {
  name: string;
  src: string;
  requestClose: () => void;
};
export type ReadPdfFileProps = {
  body: string;
  mimeType: string;
  url: string;
  encInfo?: EncryptedAttachmentInfo;
  renderViewer: (props: RenderPdfViewerProps) => ReactNode;
};
export function ReadPdfFile({ body, mimeType, url, encInfo, renderViewer }: ReadPdfFileProps) {
  const mx = useMediaClient();
  const shownUrls = useShownMediaUrls(mx);
  const useAuthentication = useMediaAuthentication();
  const [pdfViewer, setPdfViewer] = useState(false);
  useModalHistoryClose('pdf-file-viewer', () => setPdfViewer(false), pdfViewer);

  const [pdfState, loadPdf] = useAsyncCallback(
    useCallback(async () => {
      const mediaUrl = mxcUrlToHttp(shownUrls, url, useAuthentication);
      if (!mediaUrl) throw new Error('Invalid media URL');
      const fileContent = encInfo
        ? await downloadDecryptedMedia(mediaUrl, mimeType, encInfo, mx.getAccessToken())
        : await downloadMedia(mediaUrl, mx.getAccessToken());
      setPdfViewer(true);
      return receivedBlob(fileContent, 'download');
    }, [mx, shownUrls, url, useAuthentication, mimeType, encInfo])
  );
  const pdfBlob = pdfViewer && pdfState.status === AsyncStatus.Success ? pdfState.data : undefined;
  const pdfSrc = useObjectUrl(pdfBlob);

  return (
    <>
      {pdfSrc && (
        <AttachmentViewerOverlay
          open={pdfViewer}
          requestClose={() => setPdfViewer(false)}
          openerHandlesBack
        >
          {renderViewer({
            name: shownFileName(body),
            src: pdfSrc,
            requestClose: () => setPdfViewer(false),
          })}
        </AttachmentViewerOverlay>
      )}
      {pdfState.status === AsyncStatus.Error ? (
        renderFailure(pdfState.error, loadPdf, 'Open PDF')
      ) : (
        <Button
          variant="Secondary"
          fill="Solid"
          radii="300"
          size="400"
          onClick={() => (pdfState.status === AsyncStatus.Success ? setPdfViewer(true) : loadPdf())}
          disabled={pdfState.status === AsyncStatus.Loading}
          before={
            pdfState.status === AsyncStatus.Loading ? (
              <Spinner fill="Solid" size="100" variant="Secondary" />
            ) : (
              <Icon size="100" src={Icons.ArrowRight} filled />
            )
          }
        >
          <Text size="B400" truncate>
            Open PDF
          </Text>
        </Button>
      )}
    </>
  );
}

export type DownloadFileProps = {
  body: string;
  mimeType: string;
  url: string;
  info: IFileInfo;
  encInfo?: EncryptedAttachmentInfo;
};
export function DownloadFile({ body, mimeType, url, info, encInfo }: DownloadFileProps) {
  const mx = useMediaClient();
  const shownUrls = useShownMediaUrls(mx);
  const useAuthentication = useMediaAuthentication();
  const startDownload = useMediaDownload();

  const handleDownload = () => {
    const mediaUrl = mxcUrlToHttp(shownUrls, url, useAuthentication);
    if (!mediaUrl) return;
    startDownload({
      src: mediaUrl,
      encInfo,
      mimeType,
      body,
      stableId: mediaStableId(encInfo, url),
      nameUrl: url,
      kind: 'file',
      size: info.size,
    });
  };

  // Progress, completion and errors are surfaced by the download toast bar above
  // the composer, so this button just kicks off the transfer.
  return (
    <Button
      variant="Secondary"
      fill="Soft"
      radii="300"
      size="400"
      onClick={handleDownload}
      before={<Icon size="100" src={Icons.Download} filled />}
    >
      <Text size="B400" truncate>{`Download (${bytesToSize(info.size ?? 0)})`}</Text>
    </Button>
  );
}

type FileContentProps = {
  body: string;
  mimeType: string;
  renderAsTextFile: () => ReactNode;
  renderAsPdfFile: () => ReactNode;
};
export const FileContent = as<'div', FileContentProps>(
  ({ body, mimeType, renderAsTextFile, renderAsPdfFile, children, ...props }, ref) => (
    <Box direction="Column" gap="300" {...props} ref={ref}>
      {(READABLE_TEXT_MIME_TYPES.includes(mimeType) ||
        READABLE_EXT_TO_MIME_TYPE[getFileNameExt(body)]) &&
        renderAsTextFile()}
      {mimeType === 'application/pdf' && renderAsPdfFile()}
      {children}
    </Box>
  )
);
