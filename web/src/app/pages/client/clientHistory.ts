const CLIENT_GENERATION = '__diracClientGeneration';
let generation = 0;

const readGeneration = (): number => {
  try {
    return Number(window.sessionStorage.getItem(CLIENT_GENERATION)) || generation;
  } catch {
    return generation;
  }
};

export const retireClientHistory = (): void => {
  generation = readGeneration() + 1;
  try {
    window.sessionStorage.setItem(CLIENT_GENERATION, String(generation));
  } catch {
    // The generation still applies to entries in this document.
  }
};

export const isStaleClientEntry = (): boolean => {
  const prior: unknown = window.history.state?.[CLIENT_GENERATION];
  return typeof prior === 'number' && prior !== readGeneration();
};

/** Marks a signed-in entry and establishes a router index when it has none. */
export const markClientEntry = (): void => {
  const state = window.history.state;
  const previousIndex = state?.idx;
  // A hash entered outside the router can leave its index missing or invalid.
  // A room opened from this entry needs a valid index to go Back to it.
  const idx =
    typeof previousIndex === 'number' && Number.isInteger(previousIndex) && previousIndex >= 0
      ? previousIndex
      : 0;
  const current = readGeneration();
  if (state?.[CLIENT_GENERATION] !== current || previousIndex !== idx) {
    window.history.replaceState({ ...state, idx, [CLIENT_GENERATION]: current }, '');
  }
};
