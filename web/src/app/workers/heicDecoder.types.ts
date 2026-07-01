// Message contract between the main thread and the HEIC decode worker.

export type HeicDecodeRequest = {
  id: string;
  // Raw HEIC/HEIF file bytes (transferred to the worker).
  bytes: ArrayBuffer;
};

export type HeicDecodeResponse =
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
    };
