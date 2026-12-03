/** The part of a camera stream the scanner lets go of. */
export type CameraStream = Pick<MediaStream, 'getTracks'>;

function stopTracks(stream: CameraStream | undefined) {
  stream?.getTracks().forEach((track) => track.stop());
}

/** The shell's grant of the camera to the scanner (`captureGrant`). */
export type Grant = { end: () => void };

/**
 * The one owner of a scanner's camera stream. However the scanner ends, the
 * camera is let go of, and so is a stream that arrives after it ended. The
 * shell's grant of the camera ends with it: when the scanner ends, and when
 * it fails and goes on to show why.
 */
export class CameraHold {
  private stream: CameraStream | undefined;

  private over = false;

  private readonly grant: Grant | undefined;

  constructor(grant?: Grant) {
    this.grant = grant;
  }

  /** Whether the scanner has ended. */
  get ended(): boolean {
    return this.over;
  }

  /**
   * Takes the stream the camera gave. False, with the stream stopped at
   * once, when the scanner ended while the camera was opening.
   */
  take(stream: CameraStream): boolean {
    if (this.over) {
      stopTracks(stream);
      return false;
    }
    stopTracks(this.stream);
    this.stream = stream;
    return true;
  }

  /**
   * Lets go of the camera, and gives the grant back, after a failure the
   * scanner goes on to show: it captures nothing more.
   */
  release(): void {
    stopTracks(this.stream);
    this.stream = undefined;
    this.grant?.end();
  }

  /**
   * Runs one step of reading the camera, unless the scanner ended. A step
   * that throws, as one a timer runs later can, lets go of the camera and
   * hands the error to `failed`: nothing else would catch it, and the camera
   * would stay on.
   */
  step(read: () => void, failed: (error: unknown) => void): void {
    if (this.over) return;
    try {
      read();
    } catch (error) {
      this.release();
      failed(error);
    }
  }

  /** Ends the scanner: the camera is let go of, now or when it arrives. */
  end(): void {
    this.over = true;
    this.release();
  }
}
