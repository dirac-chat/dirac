import React, { useEffect, useRef, useState } from 'react';
import { Box, Text, color, config, toRem } from 'folds';
import { QrCode } from '../../../backend/protocol.gen';
import { CameraHold, cameraFrame } from './camera';
import { captureGrant, requestAndroidCapture } from '../../utils/captureGrant';

/** The light modules around a QR code that a camera needs to find it. */
const MARGIN = 4;

/**
 * A QR code for another device to scan. It is dark on light whatever the
 * theme: cameras read it that way.
 */
export function QrCodeView({ code }: { code: QrCode }) {
  const { width, modules } = code;
  const side = width + 2 * MARGIN;
  let path = '';
  for (let y = 0; y < width; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (modules[y * width + x] === '1') path += `M${x + MARGIN} ${y + MARGIN}h1v1h-1z`;
    }
  }
  return (
    <Box justifyContent="Center">
      <svg
        viewBox={`0 0 ${side} ${side}`}
        width={toRem(232)}
        height={toRem(232)}
        shapeRendering="crispEdges"
        role="img"
        aria-label="QR code to scan"
        data-testid="verification-qr-code"
        style={{ borderRadius: config.radii.R300 }}
      >
        <rect width={side} height={side} fill="#ffffff" />
        <path d={path} fill="#000000" />
      </svg>
    </Box>
  );
}

let cameraCheck: Promise<boolean> | undefined;

/**
 * Whether this device has a camera to scan another device's QR code with.
 * Asks nothing of the user: only whether one is there.
 */
export function hasCamera(): Promise<boolean> {
  cameraCheck ??= (async () => {
    try {
      if (!navigator.mediaDevices?.enumerateDevices || !window.isSecureContext) return false;
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices.some((device) => device.kind === 'videoinput');
    } catch {
      return false;
    }
  })();
  return cameraCheck;
}

/** Whether this device can scan a QR code, once that is known. */
export function useCanScan(): boolean {
  const [canScan, setCanScan] = useState(false);
  useEffect(() => {
    let alive = true;
    hasCamera().then((has) => alive && setCanScan(has));
    return () => {
      alive = false;
    };
  }, []);
  return canScan;
}

type QrScannerProps = {
  /** Called with each code the camera reads, until the scanner goes away. */
  onScan: (data: number[]) => void;
  /** What to do where the camera cannot be used; nothing where there is no other way. */
  instead?: string;
};

/**
 * The camera, reading the QR code it is pointed at. The decoder is loaded
 * only when the camera opens.
 */
export function QrScanner({ onScan, instead }: QrScannerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const onScanRef = useRef(onScan);
  onScanRef.current = onScan;
  const [failure, setFailure] = useState<'refused' | 'failed'>();

  useEffect(() => {
    // The shell's grant of the camera, for as long as the scanner is open and
    // has not failed.
    const grant = captureGrant('scan');
    // Asked from a frame of its own, which goes when the camera is let go of.
    const frame = cameraFrame(document);
    const hold = new CameraHold(grant, frame);
    const permission = new AbortController();
    let timer: number | undefined;
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    const decoder = import('jsqr');
    // A decoder that fails to load is reported below, once the camera is open.
    decoder.catch(() => undefined);

    const fail = (error: unknown) => {
      hold.release();
      if (hold.ended) return;
      setFailure(
        error instanceof DOMException && error.name === 'NotAllowedError' ? 'refused' : 'failed'
      );
    };

    (async () => {
      try {
        // The desktop and Android shells give the camera to the scanner
        // while it is open.
        await grant.ready;
        if (hold.ended) return;
        const allowed = await requestAndroidCapture(false, true, permission.signal);
        if (hold.ended) return;
        if (!allowed.video) throw new DOMException('Camera permission denied', 'NotAllowedError');
        const devices = frame.contentWindow?.navigator.mediaDevices;
        if (!devices) throw new Error('The camera frame did not open.');
        const media = await devices.getUserMedia({
          video: { facingMode: 'environment' },
          audio: false,
        });
        if (!hold.take(media)) return;
        const { default: jsQR } = await decoder;
        if (hold.ended) return;
        const video = videoRef.current;
        if (!video || !context) throw new Error('The scanner has nowhere to show the camera.');
        video.srcObject = media;
        await video.play();

        // Each frame is read in a step of its own: one that throws later,
        // from the timer, still lets go of the camera.
        const read = () =>
          hold.step(() => {
            const { videoWidth: width, videoHeight: height } = video;
            if (width > 0 && height > 0) {
              canvas.width = width;
              canvas.height = height;
              context.drawImage(video, 0, 0, width, height);
              const image = context.getImageData(0, 0, width, height);
              const found = jsQR(image.data, width, height, { inversionAttempts: 'dontInvert' });
              if (found && found.binaryData.length > 0) onScanRef.current(found.binaryData);
            }
            timer = window.setTimeout(read, 200);
          }, fail);
        read();
      } catch (error) {
        hold.release();
        fail(error);
      }
    })();

    return () => {
      hold.end();
      permission.abort();
      window.clearTimeout(timer);
    };
  }, []);

  if (failure) {
    return (
      <Text size="T200" style={{ color: color.Critical.Main }}>
        <b>
          {failure === 'refused'
            ? `Camera access is blocked. Allow access ${
                instead ? `or ${instead}` : 'to scan the code'
              }.`
            : `The camera could not be opened.${instead ? ` You can ${instead} instead.` : ''}`}
        </b>
      </Text>
    );
  }
  return (
    <Box justifyContent="Center">
      <video
        ref={videoRef}
        muted
        playsInline
        data-testid="verification-scanner"
        style={{
          width: '100%',
          maxWidth: toRem(320),
          borderRadius: config.radii.R300,
          background: '#000000',
        }}
      />
    </Box>
  );
}
