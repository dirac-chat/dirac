import type { MemberPowerTag } from '../../../../types/matrix/room';
import { IPowerLevels, readPowerLevel } from '../../../hooks/usePowerLevels';
import {
  PowerLevelTags,
  getPowerLevelTag,
  getUsedPowers,
  makePowerLevelTags,
} from '../../../hooks/usePowerLevelTags';

/** Who a level stands for, as the pages say it. */
export type Role = {
  level: number;
  name: string;
  color?: string;
};

// The app's own names, for more than one person.
const MANY: Record<string, string> = {
  Admin: 'Admins',
  Moderator: 'Moderators',
  Member: 'Members',
  Founder: 'Founders',
};
/** The usual levels, offered in every room. */
const USUAL = [100, 50, 0];
/** What only founders reach in the rooms that have them. */
const FOUNDERS = 150;

/** What a room calls its levels, the usual ones always among them. */
export const roleTags = (content: unknown, levels: IPowerLevels): PowerLevelTags => {
  const usual = Object.fromEntries(USUAL.map((level) => [`usual ${level}`, level]));
  return makePowerLevelTags(content, { ...levels, usual } as IPowerLevels);
};

export const roleName = ({ name }: MemberPowerTag): string => MANY[name] ?? name;

/** The highest level somebody without the founders' power has or could be given. */
export const highestHeld = ({ users, users_default: rest }: IPowerLevels): number =>
  Math.max(
    100,
    typeof rest === 'number' ? rest : 0,
    ...Object.values(users && typeof users === 'object' ? users : {}).filter(
      (level) => typeof level === 'number'
    )
  );

/** Names a level as the least that is needed for something. */
export const roleFrom = (
  level: number,
  tags: PowerLevelTags,
  levels: IPowerLevels,
  founders: boolean,
  founderTag?: MemberPowerTag
): Role => {
  if (founders && level > highestHeld(levels)) {
    return { level, name: 'Founders', color: founderTag?.color };
  }
  const tag = getPowerLevelTag(tags, level);
  const everyone = level === readPowerLevel.user(levels, undefined) && tag.name === 'Member';
  return { level, name: everyone ? 'Everyone' : roleName(tag), color: tag.color };
};

/** Every level a room uses, names or usually has, the highest first. */
export const levelsOffered = (
  tags: PowerLevelTags,
  levels: IPowerLevels,
  founders: boolean
): number[] => {
  const named = Object.keys(tags).map(Number).filter(Number.isInteger);
  const all = new Set([...USUAL, ...named, ...getUsedPowers(levels)]);
  if (founders && ![...all].some((level) => level > highestHeld(levels))) all.add(FOUNDERS);
  return [...all].sort((a, b) => b - a);
};
