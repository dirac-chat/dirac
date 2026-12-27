/**
 * Files a message box was given and still reads, before they are on its
 * board: a page that goes meanwhile has them nowhere. Counted for the whole
 * page, as a box reads on when its room is left.
 */
let reading = 0;

export const anyFilesBeingRead = (): boolean => reading > 0;

/** Counts `work`, which reads files for a message box, until it ends. */
export const readingFiles = async <T>(work: Promise<T>): Promise<T> => {
  reading += 1;
  try {
    return await work;
  } finally {
    reading -= 1;
  }
};
