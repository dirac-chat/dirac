const MOST_NAMES = 3;

/** Who speaks, in words: up to three by name. Nothing while nobody does. */
export const speakingText = (names: readonly string[]): string | undefined => {
  if (names.length === 0) return undefined;
  if (names.length === 1) return `${names[0]} is speaking…`;
  const others = names.length - MOST_NAMES;
  const said =
    others > 0
      ? [...names.slice(0, MOST_NAMES), `${others} ${others === 1 ? 'other' : 'others'}`]
      : names;
  return `${said.slice(0, -1).join(', ')} and ${said[said.length - 1]} are speaking…`;
};
