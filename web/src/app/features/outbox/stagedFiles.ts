import type { FileRef } from '../../../backend/protocol.gen';

/** What hands files to the backend, and drops those no command took. */
export type Stager = {
  stage(file: Blob): Promise<FileRef>;
  /** Safe for a file a command took: that one is gone already. */
  discard(file: FileRef): void;
};

/**
 * The files staged for one attempt at a command. The backend takes what a
 * command names; `release` drops whatever it did not take (the attempt was
 * withdrawn, a later file failed to stage, the command failed before it took
 * them), so that the host never keeps a file nobody will send. Called once
 * the attempt is over, whatever its outcome, and before staging again.
 */
export class StagedFiles {
  private files: FileRef[] = [];

  private readonly stager: Stager;

  constructor(stager: Stager) {
    this.stager = stager;
  }

  async stage(file: Blob): Promise<FileRef> {
    const staged = await this.stager.stage(file);
    this.files.push(staged);
    return staged;
  }

  release(): void {
    const { files } = this;
    this.files = [];
    files.forEach((file) => this.stager.discard(file));
  }
}

/** A file and, if it has one, its thumbnail, staged for one command. */
export type StagedAttachment = { file: FileRef; thumbnail?: FileRef };

/**
 * Stages a file and its thumbnail for one call, as long as it is `wanted`.
 * Answers undefined once it is not, having dropped what it staged; a file
 * that fails to stage drops what was staged before it, and the error goes on.
 */
export const stageAttachment = async (
  files: StagedFiles,
  file: Blob,
  thumbnail: Blob | undefined,
  wanted: () => boolean
): Promise<StagedAttachment | undefined> => {
  try {
    const stagedFile = await files.stage(file);
    if (!wanted()) {
      files.release();
      return undefined;
    }
    const stagedThumbnail = thumbnail && (await files.stage(thumbnail));
    if (!wanted()) {
      files.release();
      return undefined;
    }
    return { file: stagedFile, thumbnail: stagedThumbnail };
  } catch (error) {
    files.release();
    throw error;
  }
};
