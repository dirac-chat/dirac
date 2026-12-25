/** What stands for an answer that was no error of Matrix, a gateway's page for one. */
const NO_ERROR_OF_MATRIX = /^the server returned an error: \[\d+/i;

/** What a homeserver said of an error for people to read, if it did: never a code. */
export const homeserverWords = (error: {
  errcode?: string;
  message?: string;
}): string | undefined => {
  const words = error.message?.trim();
  if (!words || words === error.errcode || NO_ERROR_OF_MATRIX.test(words)) return undefined;
  return words;
};
