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

/** Marks the pages of the signed-in session until the last account signs out. */
export const markClientEntry = (): void => {
  const current = readGeneration();
  if (window.history.state?.[CLIENT_GENERATION] !== current) {
    window.history.replaceState({ ...window.history.state, [CLIENT_GENERATION]: current }, '');
  }
};
