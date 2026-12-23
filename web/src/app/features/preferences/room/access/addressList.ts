import type { JsonValue } from '../../../../../backend/protocol.gen';
import { omit } from '../../omit';

/** The content of an event, with everything in it that this version does not know. */
export type Content = Record<string, JsonValue>;

export type Address = {
  alias: string;
  /** Shown to everyone: the main one before all others. */
  shown?: 'main' | 'also';
  /** The account's homeserver has it, so it can be deleted there. */
  local: boolean;
};

const mainOf = ({ alias }: Content): string | undefined =>
  typeof alias === 'string' && alias ? alias : undefined;

const alsoOf = ({ alt_aliases: also }: Content): string[] =>
  Array.isArray(also) ? also.filter((one): one is string => typeof one === 'string') : [];

/** Every address of a room once: the main one, those also shown, those only the homeserver has. */
export const addressesOf = (content: Content, local: readonly string[]): Address[] => {
  const main = mainOf(content);
  const also = alsoOf(content);
  const all = new Set([...(main ? [main] : []), ...also, ...[...local].sort()]);
  return [...all].map((alias) => {
    let shown: Address['shown'];
    if (alias === main) shown = 'main';
    else if (also.includes(alias)) shown = 'also';
    return { alias, shown, local: local.includes(alias) };
  });
};

const withShown = (content: Content, main: string | undefined, also: string[]): Content => {
  const next = omit(content, 'alias', 'alt_aliases');
  if (main) next.alias = main;
  if (also.length > 0) next.alt_aliases = also;
  return next;
};

/** Makes an address the main one; the one before it is still shown. */
export const withMain = (content: Content, alias: string): Content => {
  const before = mainOf(content);
  const also = [...(before ? [before] : []), ...alsoOf(content)];
  return withShown(
    content,
    alias,
    [...new Set(also)].filter((one) => one !== alias)
  );
};

/** Shows an address to everyone beside the main one. */
export const withAlso = (content: Content, alias: string): Content =>
  mainOf(content) === alias
    ? content
    : withShown(content, mainOf(content), [...new Set([...alsoOf(content), alias])]);

/** Shows an address to nobody any more, the main one included. */
export const withoutAddress = (content: Content, alias: string): Content => {
  const main = mainOf(content);
  return withShown(
    content,
    main === alias ? undefined : main,
    alsoOf(content).filter((one) => one !== alias)
  );
};

/** What was typed as the part of an address before the homeserver's name. */
export const typedAddress = (
  typed: string,
  server: string
): { alias: string } | { problem: string } => {
  const text = typed.trim().replace(/^#/, '');
  const [name, ...rest] = text.split(':');
  const local = name.trim().replace(/\s+/g, '-');
  if (!local) return { problem: 'Type a name for it first.' };
  if (rest.length > 0 && rest.join(':') !== server) {
    return { problem: `An address you add here ends with :${server}.` };
  }
  return { alias: `#${local}:${server}` };
};
