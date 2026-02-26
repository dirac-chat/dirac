import React, { ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import {
  Badge,
  Box,
  Button,
  Chip,
  Icon,
  Icons,
  Modal,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  Spinner,
  Text,
  Tooltip,
  TooltipProvider,
  as,
} from 'folds';
import classNames from 'classnames';
import { BlurhashCanvas } from 'react-blurhash';
import FocusTrap from 'focus-trap-react';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { IImageInfo, MATRIX_BLUR_HASH_PROPERTY_NAME } from '../../../../types/matrix/common';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useMatrixClient } from '../../../hooks/useMatrixClient';
import * as css from './style.css';
import { bytesToSize } from '../../../utils/common';
import { FALLBACK_MIMETYPE } from '../../../utils/mimeTypes';
import { stopPropagation } from '../../../utils/keyboard';
import {
  decryptFile,
  downloadEncryptedMedia,
  downloadMedia,
  mxcUrlToHttp,
} from '../../../utils/matrix';
import { useMediaAuthentication } from '../../../hooks/useMediaAuthentication';
import { ModalWide } from '../../../styles/Modal.css';
import { validBlurHash } from '../../../utils/blurHash';

type RenderViewerProps = {
  src: string;
  alt: string;
  requestClose: () => void;
};
type RenderImageProps = {
  alt: string;
  title: string;
  src: string;
  onLoad: () => void;
  onError: () => void;
  onClick: () => void;
  tabIndex: number;
};
export type ImageContentProps = {
  body: string;
  mimeType?: string;
  url: string;
  info?: IImageInfo;
  encInfo?: EncryptedAttachmentInfo;
  autoPlay?: boolean;
  markedAsSpoiler?: boolean;
  spoilerReason?: string;
  onImageViewerOpen?: (src: string, alt: string) => void;
  renderViewer: (props: RenderViewerProps) => ReactNode;
  renderImage: (props: RenderImageProps) => ReactNode;
};
export const ImageContent = as<'div', ImageContentProps>(
  (
    {
      className,
      body,
      mimeType,
      url,
      info,
      encInfo,
      autoPlay,
      markedAsSpoiler,
      spoilerReason,
      onImageViewerOpen,
      renderViewer,
      renderImage,
      ...props
    },
    ref
  ) => {
    const mx = useMatrixClient();
    const useAuthentication = useMediaAuthentication();
    const blurHash = validBlurHash(info?.[MATRIX_BLUR_HASH_PROPERTY_NAME]);
    const encInfoKey = useMemo(() => (encInfo ? JSON.stringify(encInfo) : ''), [encInfo]);
    const requestKey = `${url}|${mimeType ?? FALLBACK_MIMETYPE}|${useAuthentication ? 'auth' : 'anon'
      }|${encInfoKey}`;

    const [load, setLoad] = useState(false);
    const [error, setError] = useState(false);
    const [viewer, setViewer] = useState(false);
    const [blurred, setBlurred] = useState(markedAsSpoiler ?? false);
    const [autoLoadedKey, setAutoLoadedKey] = useState<string>();
    const [pendingKey, setPendingKey] = useState<string>();
    const [resolved, setResolved] = useState<{ key: string; src: string }>();

    const [srcState, loadSrc] = useAsyncCallback(
      useCallback(async () => {
        const mediaUrl = mxcUrlToHttp(mx, url, useAuthentication);
        if (!mediaUrl) throw new Error('Invalid media URL');
        const parsedEncInfo = encInfoKey
          ? (JSON.parse(encInfoKey) as EncryptedAttachmentInfo)
          : undefined;
        if (parsedEncInfo) {
          const fileContent = await downloadEncryptedMedia(
            mediaUrl,
            (encBuf) => decryptFile(encBuf, mimeType ?? FALLBACK_MIMETYPE, parsedEncInfo),
            mx.getAccessToken()
          );
          return URL.createObjectURL(fileContent);
        }
        if (useAuthentication) {
          const fileContent = await downloadMedia(mediaUrl, mx.getAccessToken());
          return URL.createObjectURL(fileContent);
        }
        return mediaUrl;
      }, [mx, url, useAuthentication, mimeType, encInfoKey])
    );

    const handleLoad = () => {
      setLoad(true);
    };
    const handleError = () => {
      setLoad(false);
      setError(true);
    };

    const handleRetry = () => {
      setError(false);
      setPendingKey(requestKey);
      loadSrc();
    };

    const loadCurrentSrc = useCallback(() => {
      setPendingKey(requestKey);
      loadSrc();
    }, [requestKey, loadSrc]);

    useEffect(() => {
      setLoad(false);
      setError(false);
    }, [requestKey]);

    useEffect(() => {
      if (!autoPlay) return;
      if (autoLoadedKey === requestKey) return;
      setAutoLoadedKey(requestKey);
      loadCurrentSrc();
    }, [autoPlay, autoLoadedKey, requestKey, loadCurrentSrc]);

    useEffect(() => {
      if (srcState.status !== AsyncStatus.Success || !pendingKey) return;
      setResolved((current) => {
        if (current?.key === pendingKey && current.src === srcState.data) return current;
        return {
          key: pendingKey,
          src: srcState.data,
        };
      });
    }, [srcState.status, srcState.data, pendingKey]);

    const resolvedForCurrent = resolved?.key === requestKey ? resolved.src : undefined;
    const successForCurrent =
      pendingKey === requestKey && srcState.status === AsyncStatus.Success
        ? srcState.data
        : undefined;
    const requestInFlight = pendingKey === requestKey && srcState.status === AsyncStatus.Loading;
    const requestFailed = pendingKey === requestKey && srcState.status === AsyncStatus.Error;
    const srcForCurrent = successForCurrent ?? resolvedForCurrent;

    return (
      <Box className={classNames(css.RelativeBase, className)} {...props} ref={ref}>
        {typeof srcForCurrent === 'string' && !onImageViewerOpen && (
          <Overlay open={viewer} backdrop={<OverlayBackdrop />}>
            <OverlayCenter>
              <FocusTrap
                focusTrapOptions={{
                  initialFocus: false,
                  onDeactivate: () => setViewer(false),
                  clickOutsideDeactivates: true,
                  escapeDeactivates: stopPropagation,
                }}
              >
                <Modal
                  className={ModalWide}
                  size="500"
                  onContextMenu={(evt: any) => evt.stopPropagation()}
                >
                  {renderViewer({
                    src: srcForCurrent,
                    alt: body,
                    requestClose: () => setViewer(false),
                  })}
                </Modal>
              </FocusTrap>
            </OverlayCenter>
          </Overlay>
        )}
        {typeof blurHash === 'string' && !load && (
          <BlurhashCanvas
            style={{ width: '100%', height: '100%' }}
            width={32}
            height={32}
            hash={blurHash}
            punch={1}
          />
        )}
        {!autoPlay && !markedAsSpoiler && !srcForCurrent && !requestInFlight && !requestFailed && (
          <Box className={css.AbsoluteContainer} alignItems="Center" justifyContent="Center">
            <Button
              variant="Secondary"
              fill="Solid"
              radii="300"
              size="300"
              onClick={loadCurrentSrc}
              before={<Icon size="Inherit" src={Icons.Photo} filled />}
            >
              <Text size="B300">View</Text>
            </Button>
          </Box>
        )}
        {typeof srcForCurrent === 'string' && (
          <Box className={classNames(css.AbsoluteContainer, blurred && css.Blur)}>
            {renderImage({
              alt: body,
              title: body,
              src: srcForCurrent,
              onLoad: handleLoad,
              onError: handleError,
              onClick: () => {
                if (onImageViewerOpen) {
                  onImageViewerOpen(srcForCurrent, body);
                  return;
                }
                setViewer(true);
              },
              tabIndex: 0,
            })}
          </Box>
        )}
        {blurred && !error && srcState.status !== AsyncStatus.Error && (
          <Box className={css.AbsoluteContainer} alignItems="Center" justifyContent="Center">
            <TooltipProvider
              tooltip={
                typeof spoilerReason === 'string' && (
                  <Tooltip variant="Secondary">
                    <Text>{spoilerReason}</Text>
                  </Tooltip>
                )
              }
              position="Top"
              align="Center"
            >
              {(triggerRef) => (
                <Chip
                  ref={triggerRef}
                  variant="Secondary"
                  radii="Pill"
                  size="500"
                  outlined
                  onClick={() => {
                    setBlurred(false);
                    if (!srcForCurrent && !requestInFlight) {
                      loadCurrentSrc();
                    }
                  }}
                >
                  <Text size="B300">Spoiler</Text>
                </Chip>
              )}
            </TooltipProvider>
          </Box>
        )}
        {requestInFlight && !load && !blurred && !srcForCurrent && (
          <Box className={css.AbsoluteContainer} alignItems="Center" justifyContent="Center">
            <Spinner variant="Secondary" />
          </Box>
        )}
        {(error || requestFailed) && !srcForCurrent && (
          <Box className={css.AbsoluteContainer} alignItems="Center" justifyContent="Center">
            <TooltipProvider
              tooltip={
                <Tooltip variant="Critical">
                  <Text>Failed to load image!</Text>
                </Tooltip>
              }
              position="Top"
              align="Center"
            >
              {(triggerRef) => (
                <Button
                  ref={triggerRef}
                  size="300"
                  variant="Critical"
                  fill="Soft"
                  outlined
                  radii="300"
                  onClick={handleRetry}
                  before={<Icon size="Inherit" src={Icons.Warning} filled />}
                >
                  <Text size="B300">Retry</Text>
                </Button>
              )}
            </TooltipProvider>
          </Box>
        )}
        {!load && typeof info?.size === 'number' && (
          <Box className={css.AbsoluteFooter} justifyContent="End" alignContent="Center" gap="200">
            <Badge variant="Secondary" fill="Soft">
              <Text size="L400">{bytesToSize(info.size)}</Text>
            </Badge>
          </Box>
        )}
      </Box>
    );
  }
);
