// The change `/acl` makes to a room's server rules (`m.room.server_acl`).
// The rules decide which servers may take part in the room: a server must be
// allowed and not denied. A room without rules lets every server in; rules
// that allow none let nobody in, this account's own server included.

/** What a room's server rules say, with whatever else is in the event. */
export type ServerRules = Record<string, unknown>;

export type ServerRulesChange = {
  allow: string[];
  deny: string[];
  removeAllow: string[];
  removeDeny: string[];
};

/** Whether a name matches an entry, in which `*` stands for any text and `?` for a character. */
const matches = (entry: string, name: string): boolean => {
  let at = 0;
  let star = -1;
  let from = 0;
  for (let i = 0; i < name.length; ) {
    if (entry[at] === '*') {
      star = at;
      from = i;
      at += 1;
    } else if (entry[at] === '?' || entry[at] === name[i]) {
      at += 1;
      i += 1;
    } else if (star >= 0) {
      at = star + 1;
      from += 1;
      i = from;
    } else {
      return false;
    }
  }
  while (entry[at] === '*') at += 1;
  return at === entry.length;
};

const isAddress = (name: string): boolean =>
  name.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(name);

const namesIn = (list: unknown): string[] =>
  Array.isArray(list) ? list.filter((name): name is string => typeof name === 'string') : [];

/** Whether the rules let a server take part; its port says nothing here. */
export const letsIn = (rules: ServerRules, server: string): boolean => {
  const name = server.replace(/:\d+$/, '').toLowerCase();
  const listed = (list: unknown) =>
    namesIn(list).some((entry) => matches(entry.toLowerCase(), name));
  if (rules.allow_ip_literals === false && isAddress(name)) return false;
  return !listed(rules.deny) && listed(rules.allow);
};

const changed = (list: unknown, add: string[], remove: string[]): unknown => {
  if (!add.some((name) => !namesIn(list).includes(name)) && !remove.length) return list;
  const kept = namesIn(list).filter((name) => !remove.includes(name));
  return [...new Set([...kept, ...add.filter((name) => !remove.includes(name))])];
};

const same = (one: unknown, other: unknown): boolean =>
  JSON.stringify(one) === JSON.stringify(other);

/**
 * The room's rules after a change, given the ones it has (undefined when it
 * has none); throws with what to tell the user when there is nothing to
 * change, or when the result would let no server in, or not `ownServer`.
 * What the change does not name stays as it is.
 */
export const changeServerRules = (
  rules: ServerRules | undefined,
  { allow, deny, removeAllow, removeDeny }: ServerRulesChange,
  ownServer: string
): ServerRules => {
  if (![allow, deny, removeAllow, removeDeny].some((names) => names.length))
    throw new Error('name a server, for example /acl -d servername');
  // As the room stands without rules.
  const before = rules ?? { allow: ['*'], deny: [] };
  const allowed = changed(before.allow, allow, removeAllow);
  const denied = changed(before.deny, deny, removeDeny);
  if (same(allowed, before.allow) && same(denied, before.deny))
    throw new Error('the server rules already say so');

  const after: ServerRules = { ...before };
  if (allowed !== undefined) after.allow = allowed;
  if (denied !== undefined) after.deny = denied;
  if (namesIn(after.allow).length === 0)
    throw new Error('no server would be allowed in this room any more. Allow all with -a *');
  if (!letsIn(after, ownServer))
    throw new Error(`your own server, ${ownServer}, would be shut out of this room`);
  return after;
};
