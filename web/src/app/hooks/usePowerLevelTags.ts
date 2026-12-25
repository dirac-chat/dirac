import type { MemberPowerTag } from '../../types/matrix/room';
import { IPowerLevels, PowerLevelActions, levelIn, readPowerLevel } from './usePowerLevels';

/** What a room calls its levels, by level. */
export type PowerLevelTags = Record<number, MemberPowerTag>;

/** The usual names, the highest level first. Other apps show the same ones. */
const USUAL: readonly (readonly [level: number, tag: MemberPowerTag])[] = [
  [9001, { name: 'Goku', color: '#ff6a00' }],
  [150, { name: 'Manager', color: '#ff6a7f' }],
  [101, { name: 'Founder', color: '#0000ff' }],
  [100, { name: 'Admin', color: '#0088ff' }],
  [50, { name: 'Moderator', color: '#1fd81f' }],
  [0, { name: 'Member', color: '#91cfdf' }],
  [-1, { name: 'Muted', color: '#888888' }],
];

const usualTag = (level: number): MemberPowerTag => {
  const [from, tag] = USUAL.find(([usual]) => usual <= level) ?? [];
  if (tag && from === level) return tag;
  return { name: `${tag?.name ?? 'Team'} ${level}` };
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The level a key names, if it is a whole number written plainly. */
const levelOfKey = (key: string): number | undefined => {
  const level = Number(key);
  return Number.isSafeInteger(level) && String(level) === key ? level : undefined;
};

/**
 * A role as the room has it. Its looks are written by strangers: what is of
 * another kind than it should be is left out, and what is not known here is
 * kept, as the settings write the roles back.
 */
const roleIn = (value: unknown): MemberPowerTag | undefined => {
  if (!isObject(value) || typeof value.name !== 'string') return undefined;
  const { color, icon, ...others } = value;
  return {
    ...others,
    name: value.name,
    ...(typeof color === 'string' && { color }),
    ...(isObject(icon) && typeof icon.key === 'string' && { icon }),
  };
};

/** The actions every room has a level for. */
const ACTIONS: PowerLevelActions[] = ['invite', 'redact', 'kick', 'ban'];

/** Every level the room names anywhere, and the defaults that hold in it, written or not. */
export const getUsedPowers = (levels: IPowerLevels): Set<number> => {
  const used = new Set<number>();
  const note = (level: number | undefined) => {
    if (Number.isSafeInteger(level)) used.add(level as number);
  };

  note(readPowerLevel.user(levels, undefined));
  note(readPowerLevel.event(levels, undefined));
  note(readPowerLevel.state(levels, undefined));
  note(readPowerLevel.notification(levels, 'room'));
  ACTIONS.forEach((action) => note(readPowerLevel.action(levels, action)));
  note(levelIn(levels.historical));
  // Text stands for a level only where a level belongs.
  [levels.users, levels.events, levels.notifications].forEach((names: unknown) => {
    if (isObject(names)) Object.values(names).forEach((value) => note(levelIn(value)));
  });

  const left: unknown[] = [levels];
  while (left.length > 0) {
    const value = left.pop();
    if (typeof value === 'number') note(value);
    else if (typeof value === 'object' && value !== null) left.push(...Object.values(value));
  }
  return used;
};

/** The levels that have a role, the highest first. */
export const getPowers = (tags: PowerLevelTags): number[] =>
  Object.keys(tags)
    .map(Number)
    .sort((a, b) => b - a);

/** The role of a level, also of one that nothing in the room uses. */
export const getPowerLevelTag = (tags: PowerLevelTags, level: number): MemberPowerTag =>
  tags[level] ?? usualTag(level);

/** The room's own roles (`content` is its state), and the usual one for each other level in use. */
export const makePowerLevelTags = (content: unknown, levels: IPowerLevels): PowerLevelTags => {
  const tags: PowerLevelTags = {};
  Object.entries(isObject(content) ? content : {}).forEach(([key, value]) => {
    const level = levelOfKey(key);
    const role = roleIn(value);
    if (level !== undefined && role) tags[level] = role;
  });
  getUsedPowers(levels).forEach((level) => {
    tags[level] ??= usualTag(level);
  });
  return tags;
};
