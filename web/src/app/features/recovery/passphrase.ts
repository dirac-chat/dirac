/**
 * The passphrase a recovery is set up with, as typed: none when the field is
 * empty. One of spaces only is refused, as it could never be entered again:
 * the field that opens recovery takes nothing that is blank.
 */
export function chosenPassphrase(typed: string | undefined): string | undefined {
  if (!typed) return undefined;
  if (!typed.trim()) {
    throw new Error(
      'A passphrase can’t contain only spaces. Leave it blank or add another character.'
    );
  }
  return typed;
}
