/** What was typed after a command: what stands before its flags, and what follows each of them. */
export type CommandInput<Flag extends string> = {
  content: string;
  flags: Partial<Record<Flag, string>>;
};

/**
 * Reads the flags a command knows out of what was typed after it, as in
 * `@ann:example.org -r a reason`. Only those are flags, each where it stands
 * first as a word of its own; everything else that starts with a hyphen, a
 * second `-r` too, belongs to the text it stands in.
 */
export const readFlags = <Flag extends string>(
  payload: string,
  known: readonly Flag[]
): CommandInput<Flag> => {
  const found: { flag: Flag; from: number; to: number }[] = [];
  Array.from(payload.matchAll(/(?<=^|\s)-(\w+)(?=\s|$)/g)).forEach((match) => {
    const flag = known.find((name) => name === match[1]);
    if (!flag || found.some((earlier) => earlier.flag === flag)) return;
    const from = match.index ?? 0;
    found.push({ flag, from, to: from + match[0].length });
  });

  const flags: Partial<Record<Flag, string>> = {};
  found.forEach(({ flag, to }, index) => {
    flags[flag] = payload.slice(to, found[index + 1]?.from).trim();
  });
  return { content: payload.slice(0, found[0]?.from).trim(), flags };
};
