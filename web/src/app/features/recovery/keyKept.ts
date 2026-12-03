/**
 * Whether the user holds a copy of a new Recovery Key, which is what lets the
 * dialog that shows it go on. A save that reported the file written, a copy
 * that the clipboard took, or showing the key (to write it down) counts. A Save dialog closed without
 * saving, a failed save and a failed copy each leave it as it was and say
 * so. In a browser, a download is handed to the browser, which tells the
 * page nothing more: it counts as saved there.
 */
export type KeyKept = {
  kept: boolean;
  /** What the last attempt that did not keep the key says. */
  notice?: string;
};

export type KeyAttempt =
  | { kind: 'saved' }
  | { kind: 'saveCancelled' }
  | { kind: 'saveFailed'; message: string }
  | { kind: 'copied' }
  | { kind: 'copyFailed' }
  | { kind: 'shown' };

export const KEY_NOT_KEPT: KeyKept = { kept: false };

export const keyKeptAfter = (state: KeyKept, attempt: KeyAttempt): KeyKept => {
  switch (attempt.kind) {
    case 'saved':
    case 'copied':
    case 'shown':
      return { kept: true };
    case 'saveCancelled':
      return {
        kept: state.kept,
        notice: state.kept
          ? undefined
          : 'The Recovery Key was not saved: the Save dialog was closed. Download it again, or copy it.',
      };
    case 'saveFailed':
      return {
        kept: state.kept,
        notice: `${attempt.message} Try again, or copy the Recovery Key.`,
      };
    case 'copyFailed':
      return {
        kept: state.kept,
        notice: 'The Recovery Key could not be copied. Download it, or show it and write it down.',
      };
    default:
      return state;
  }
};
