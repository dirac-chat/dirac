/**
 * Gives each poll one transaction ID for as long as nothing in it changes: a
 * poll sent again after the answer was lost is the same one, which the backend
 * queues once. A changed poll is another.
 */
export const pollTransactions = (
  newId: () => string = () => window.crypto.randomUUID().replace(/-/g, '')
): ((event: unknown) => string) => {
  let last: { event: string; id: string } | undefined;
  return (event) => {
    const now = JSON.stringify(event);
    if (last?.event !== now) last = { event: now, id: newId() };
    return last.id;
  };
};
