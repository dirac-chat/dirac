/** The part of a camera stream the scanner lets go of. */
export type CameraStream = Pick<MediaStream, 'getTracks'>;

function stopTracks(stream: CameraStream | undefined) {
  stream?.getTracks().forEach((track) => track.stop());
}

/**
 * The one owner of a scanner's camera stream. However the scanner ends, the
 * camera is let go of, and so is a stream that arrives after it ended.
 */
export class CameraHold {
  private stream: CameraStream | undefined;

  private over = false;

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

  /** Lets go of the camera, after a failure the scanner goes on to show. */
  release(): void {
    stopTracks(this.stream);
    this.stream = undefined;
  }

  /** Ends the scanner: the camera is let go of, now or when it arrives. */
  end(): void {
    this.over = true;
    this.release();
  }
}
