// Message contract between the main thread and the HEIC decode worker.

export type HeicDecodeRequest = {
  id: string;
  // Raw HEIC/HEIF file bytes (transferred to the worker).
  bytes: ArrayBuffer;
  /** The most pixels the picture may have to be decoded. */
  maxPixels: number;
  /**
   * For a preview: the longest side the answer may have. The picture is
   * shrunk in the worker, so only the small one comes back.
   */
  maxSize?: number;
};

export type HeicDecodeResponse =
  | {
      id: string;
      /** The decoder is loaded and starts on the file. */
      started: true;
    }
  | {
      id: string;
      ok: true;
      width: number;
      height: number;
      // Transferred RGBA pixel buffer (width * height * 4 bytes).
      rgba: ArrayBuffer;
    }
  | {
      id: string;
      ok: false;
      error: string;
      /** The picture has more pixels than the request allows. */
      tooLarge?: boolean;
    };
