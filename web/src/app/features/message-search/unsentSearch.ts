// What was put into a search and not sent yet, by the place it was put in. A
// search bar is taken away and shown anew as its window narrows or another
// room opens; what was typed is still there then, until Dirac closes.

export type UnsentSearch = {
  text: string;
  /** The scope, filters and order chosen, where nothing was sent before. */
  draft?: string;
};

const unsent = new Map<string, UnsentSearch>();

const keyOf = (account: string, place: string) => `${account}\n${place}`;

export const unsentSearch = (account: string, place: string): UnsentSearch | undefined =>
  unsent.get(keyOf(account, place));

/** Keeps what is unsent at a place, or, without it, forgets what was. */
export const keepUnsentSearch = (account: string, place: string, search?: UnsentSearch): void => {
  if (search) unsent.set(keyOf(account, place), search);
  else unsent.delete(keyOf(account, place));
};

/** Forgets all that an account did not send, for when it is removed. */
export const dropUnsentSearches = (account: string): void => {
  [...unsent.keys()].forEach((key) => {
    if (key.startsWith(keyOf(account, ''))) unsent.delete(key);
  });
};
