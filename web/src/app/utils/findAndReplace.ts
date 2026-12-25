/**
 * The parts of a text in order: what `regex`, a global one, finds turned into
 * something else by `replace`, and what stands between by `convertPart`.
 */
export const findAndReplace = <R, C>(
  text: string,
  regex: RegExp,
  replace: (match: RegExpMatchArray) => R,
  convertPart: (text: string) => C
): (R | C)[] => {
  const parts: (R | C)[] = [];
  let end = 0;
  Array.from(text.matchAll(regex)).forEach((match) => {
    if (match.index > end) parts.push(convertPart(text.slice(end, match.index)));
    parts.push(replace(match));
    end = match.index + match[0].length;
  });
  if (end < text.length) parts.push(convertPart(text.slice(end)));
  return parts;
};
