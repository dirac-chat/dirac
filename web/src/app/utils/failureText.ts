/** What failed, and why as far as that is known: "The vote was not sent: Not now." */
export const failureText = (what: string, error: unknown): string => {
  const reason = error instanceof Error ? error.message.trim() : '';
  if (!reason) return `${what}.`;
  return /[.!?]$/.test(reason) ? `${what}: ${reason}` : `${what}: ${reason}.`;
};
