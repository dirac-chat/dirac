/**
 * Lets a navigation that has to look something up first go ahead only if
 * nothing has moved since it began: no newer navigation through the gate, and
 * the page is still where it was (the user may have clicked a link in the
 * meantime).
 */
export const createNavigationGate = (where: () => string) => {
  let latest = 0;
  return {
    /** Marks the start of a navigation; the result says whether it is still the latest. */
    begin(): () => boolean {
      latest += 1;
      const mine = latest;
      const at = where();
      return () => mine === latest && where() === at;
    },
    /** Drops every pending navigation, as when the client is shown for another account. */
    cancel(): void {
      latest += 1;
    },
  };
};
