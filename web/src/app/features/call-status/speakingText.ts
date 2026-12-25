const MOST_NAMES = 3;

/** A piece of what is said: who, which stands out, or what is between. */
export type SpokenPart = { text: string; who: boolean };

/** Who speaks, in words: up to three by name. Nothing while nobody does. */
export const speakingText = (names: readonly string[]): SpokenPart[] => {
  if (names.length === 0) return [];
  const others = names.length - MOST_NAMES;
  const rest = others === 1 ? 'one other person' : `${others} others`;
  const said = others > 0 ? [...names.slice(0, MOST_NAMES), rest] : names;
  const last = said.length - 1;
  const parts = said.flatMap((name, index): SpokenPart[] => {
    const who = { text: name, who: true };
    if (index === 0) return [who];
    return [{ text: index === last ? ' and ' : ', ', who: false }, who];
  });
  return [...parts, { text: ` ${last === 0 ? 'is' : 'are'} speaking...`, who: false }];
};
