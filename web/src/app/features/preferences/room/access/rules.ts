import type { Content } from './addressList';

export type JoinRule = 'invite' | 'knock' | 'restricted' | 'knock_restricted' | 'public';

const RULES: readonly JoinRule[] = ['invite', 'knock', 'restricted', 'knock_restricted', 'public'];

/** The rule of a room; undefined for one this version does not know. */
export const joinRuleOf = (content: Content | undefined): JoinRule | undefined => {
  const rule = content?.join_rule ?? 'invite';
  if (rule === 'private') return 'invite';
  return RULES.find((one) => one === rule);
};

export const followsSpaces = (rule: JoinRule | undefined): boolean =>
  rule === 'restricted' || rule === 'knock_restricted';

/** Whether a room version, by its number, takes a rule; one with a name of its own is new. */
export const takesRule = (version: string | undefined, rule: JoinRule): boolean => {
  const from = { invite: 1, public: 1, knock: 7, restricted: 8, knock_restricted: 10 }[rule];
  const number = Number(version ?? '1');
  return Number.isNaN(number) || number >= from;
};

type Allowed = { type?: unknown; room_id?: unknown };
const allowOf = (content: Content): unknown[] =>
  Array.isArray(content.allow) ? content.allow : [];

/** The spaces and rooms whose members the rule lets in. */
export const allowedRooms = (content: Content | undefined): string[] =>
  allowOf(content ?? {}).flatMap((one) => {
    const { type, room_id: id } = (one ?? {}) as Allowed;
    return type === 'm.room_membership' && typeof id === 'string' ? [id] : [];
  });

/**
 * The event with another rule. What it lets in already stays when the rule
 * before followed spaces too, entries of other apps among it.
 */
export const withRule = (content: Content, rule: JoinRule, spaces: string[]): Content => {
  if (!followsSpaces(rule)) return { ...content, join_rule: rule };
  const kept = followsSpaces(joinRuleOf(content)) ? allowOf(content) : [];
  const known = allowedRooms({ allow: kept } as Content);
  const added = spaces
    .filter((id) => !known.includes(id))
    .map((id) => ({ type: 'm.room_membership', room_id: id }));
  return { ...content, join_rule: rule, allow: [...kept, ...added] } as Content;
};

/**
 * The spaces among `candidates` that list the room, as the homeserver has
 * them now. One the account may not look into counts as not listing it.
 */
export const spacesListing = async (
  candidates: readonly string[],
  readChild: (space: string) => Promise<Content | undefined>
): Promise<string[]> => {
  const answers = await Promise.all(
    candidates.map(async (space) => {
      const via = (await readChild(space))?.via;
      return Array.isArray(via) && via.length > 0;
    })
  );
  return candidates.filter((_, index) => answers[index]);
};
