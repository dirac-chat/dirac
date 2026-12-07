import { IPowerLevels } from './usePowerLevels';
import { MemberPowerTag } from '../../types/matrix/room';

export type PowerLevelTags = Record<number, MemberPowerTag>;

const powerSortFn = (a: number, b: number) => b - a;
const sortPowers = (powers: number[]): number[] => powers.sort(powerSortFn);

export const getPowers = (tags: PowerLevelTags): number[] => {
  const powers: number[] = Object.keys(tags)
    .map((p) => {
      const power = parseInt(p, 10);
      if (Number.isNaN(power)) {
        return undefined;
      }
      return power;
    })
    .filter((power) => typeof power === 'number');

  return sortPowers(powers);
};

export const getUsedPowers = (powerLevels: IPowerLevels): Set<number> => {
  const powers: Set<number> = new Set();

  const findAndAddPower = (data: Record<string, unknown>) => {
    Object.keys(data).forEach((key) => {
      const powerOrAny: unknown = data[key];

      if (typeof powerOrAny === 'number') {
        powers.add(powerOrAny);
        return;
      }
      if (powerOrAny && typeof powerOrAny === 'object') {
        findAndAddPower(powerOrAny as Record<string, unknown>);
      }
    });
  };

  findAndAddPower(powerLevels);

  return powers;
};

/**
 * The default founder color. Like every default color here it is a literal of
 * middle lightness, kept away from the accent's blue, so that it reads the
 * same in light and dark and is stored as it is when a room edits its tags.
 */
export const FOUNDER_TAG_COLOR = '#a35fd6';

const DEFAULT_TAGS: PowerLevelTags = {
  9001: {
    name: 'Goku',
    color: '#ff6a00',
  },
  150: {
    name: 'Manager',
    color: '#ff6a7f',
  },
  101: {
    name: 'Founder',
    color: FOUNDER_TAG_COLOR,
  },
  100: {
    name: 'Admin',
    color: '#c2569a',
  },
  50: {
    name: 'Moderator',
    color: '#3e9e5a',
  },
  // Members keep the text color, so names stand out only for a role.
  0: {
    name: 'Member',
  },
  [-1]: {
    name: 'Muted',
    color: '#888888',
  },
};

const generateFallbackTag = (powerLevelTags: PowerLevelTags, power: number): MemberPowerTag => {
  const highToLow = sortPowers(getPowers(powerLevelTags));

  const tagPower = highToLow.find((p) => p < power);
  const tag = typeof tagPower === 'number' ? powerLevelTags[tagPower] : undefined;

  return {
    name: tag ? `${tag.name} ${power}` : `Team ${power}`,
  };
};

/** The tags a room set, completed with a tag for every level it uses. */
export const makePowerLevelTags = (
  content: PowerLevelTags | undefined,
  powerLevels: IPowerLevels
): PowerLevelTags => {
  const powerToTags: PowerLevelTags = { ...content };

  const powers = getUsedPowers(powerLevels);
  Array.from(powers).forEach((power) => {
    if (powerToTags[power]?.name === undefined) {
      powerToTags[power] = DEFAULT_TAGS[power] ?? generateFallbackTag(DEFAULT_TAGS, power);
    }
  });

  return powerToTags;
};

export const getPowerLevelTag = (
  powerLevelTags: PowerLevelTags,
  powerLevel: number
): MemberPowerTag => {
  const tag: MemberPowerTag | undefined = powerLevelTags[powerLevel];
  return tag ?? generateFallbackTag(powerLevelTags, powerLevel);
};
