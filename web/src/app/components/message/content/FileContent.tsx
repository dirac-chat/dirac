import React, { ReactNode, useCallback, useState } from 'react';
import { Box, Button, Icon, Icons, Spinner, Text, as, color } from 'folds';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { IFileInfo } from '../../../../types/matrix/common';
import { AsyncState, AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useObjectUrl } from '../../../utils/media/objectUrls';
import { receivedBlob } from '../../../utils/media/receivedMedia';
import { useShownMediaUrls } from '../../../hooks/useMediaShownFor';
import { useMediaClient } from '../../../hooks/useMediaClient';
import { bytesToSize } from '../../../utils/common';
import { textFileLanguage } from '../../../utils/textFiles';
import {
  MediaTooLargeError,
  downloadDecryptedMedia,
  downloadMedia,
  mxcUrlToHttp,
} from '../../../utils/matrix';
import { useMediaAuthentication } from '../../../hooks/useMediaAuthentication';
import { Announced } from '../../Announced';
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

type OpenButtonProps = {
  state: AsyncState<unknown>;
  onOpen: () => void;
  children: string;
};
/**
 * Opens a file in the app. It stays the same button while the file is fetched
 * and when that fails, so that it keeps the focus, and says below it why
 * nothing opened: where the pointer already is, no hint would come.
 */
function OpenButton({ state, onOpen, children }: OpenButtonProps) {
  const loading = state.status === AsyncStatus.Loading;
  const failed = state.status === AsyncStatus.Error;
  if (failed && state.error instanceof MediaTooLargeError) return renderTooLarge();

  let before = <Icon size="100" src={Icons.ArrowRight} filled />;
  if (loading) before = <Spinner fill="Solid" size="100" variant="Secondary" />;
  if (failed) before = <Icon size="100" src={Icons.Warning} filled />;
  return (
    <>
      <Button
        variant={failed ? 'Critical' : 'Secondary'}
        fill={failed ? 'Soft' : 'Solid'}
        outlined={failed}
        radii="300"
        size="400"
        onClick={loading ? undefined : onOpen}
        aria-disabled={loading}
        before={before}
      >
        <Text size="B400" truncate>
          {children}
        </Text>
      </Button>
      <Announced>
        {failed && (
          <Text size="T200" style={{ color: color.Critical.Main }}>
            Failed to load file!
          </Text>
        )}
      </Announced>
    </>
  );
}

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
            langName: textFileLanguage(body, mimeType) ?? '',
            requestClose: () => setTextViewer(false),
          })}
        </AttachmentViewerOverlay>
      )}
      <OpenButton
        state={textState}
        onOpen={() => (textState.status === AsyncStatus.Success ? setTextViewer(true) : loadText())}
      >
        Open File
      </OpenButton>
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
      <OpenButton
        state={pdfState}
        onOpen={() => (pdfState.status === AsyncStatus.Success ? setPdfViewer(true) : loadPdf())}
      >
        Open PDF
      </OpenButton>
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
    startDownload({
      src: mxcUrlToHttp(shownUrls, url, useAuthentication),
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
      <Text size="B400" truncate>
        {typeof info.size === 'number' && info.size > 0
          ? `Download (${bytesToSize(info.size)})`
          : 'Download'}
      </Text>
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
      {textFileLanguage(body, mimeType) !== undefined && renderAsTextFile()}
      {mimeType === 'application/pdf' && renderAsPdfFile()}
      {children}
    </Box>
  )
);
