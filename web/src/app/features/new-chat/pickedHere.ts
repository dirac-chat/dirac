/**
 * Whom the user last chose to write to elsewhere in the app, on the way to
 * the page of a new chat. An address alone, such as that of a link, picks
 * nobody.
 */
let picked: string | undefined;

export const pickForNewChat = (userId: string): void => {
  picked = userId;
};

export const pickedHere = (userId: string): boolean => picked === userId;
