import { IPowerLevels, readPowerLevel } from './usePowerLevels';
import { MemberPowerTag } from '../../types/matrix/room';

export type PowerLevelTags = Record<number, MemberPowerTag>;

const powerSortFn = (a: number, b: number) => b - a;
const sortPowers = (powers: number[]): number[] => powers.sort(powerSortFn);

/** The power level a key stands for: a whole number, written plainly. */
const powerOfKey = (key: string): number | undefined => {
  const power = Number(key);
  return Number.isSafeInteger(power) && String(power) === key ? power : undefined;
};

export const getPowers = (tags: PowerLevelTags): number[] => {
  const powers = Object.keys(tags).map(powerOfKey);
  return sortPowers(powers.filter((power) => power !== undefined));
};

/** Every level that applies in the room, also those its power levels leave out. */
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
  [
    readPowerLevel.user(powerLevels, undefined),
    readPowerLevel.event(powerLevels, undefined),
    readPowerLevel.state(powerLevels, undefined),
    ...(['invite', 'redact', 'kick', 'ban'] as const).map((action) =>
      readPowerLevel.action(powerLevels, action)
    ),
    readPowerLevel.notification(powerLevels, 'room'),
    // Those that old rooms write as text.
    ...Object.keys(powerLevels.users ?? {}).map((id) => readPowerLevel.user(powerLevels, id)),
    ...Object.keys(powerLevels.events ?? {}).map((type) => readPowerLevel.state(powerLevels, type)),
  ].forEach((power) => powers.add(power));

  return powers;
};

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
    color: '#0000ff',
  },
  100: {
    name: 'Admin',
    color: '#0088ff',
  },
  50: {
    name: 'Moderator',
    color: '#1fd81f',
  },
  0: {
    name: 'Member',
    color: '#91cfdf',
  },
  [-1]: {
    name: 'Muted',
    color: '#888888',
  },
};

/** What a level is called that the room has no name for. */
const usualTag = (power: number): MemberPowerTag => {
  const usual: MemberPowerTag | undefined = DEFAULT_TAGS[power];
  if (usual) return usual;
  const highToLow = getPowers(DEFAULT_TAGS);

  const tagPower = highToLow.find((p) => p < power);
  const tag = typeof tagPower === 'number' ? DEFAULT_TAGS[tagPower] : undefined;

  return {
    name: tag ? `${tag.name} ${power}` : `Team ${power}`,
  };
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** A tag as a room set it, without what is not of its kind; none without a name. */
const readTag = (value: unknown): MemberPowerTag | undefined => {
  if (!isObject(value) || typeof value.name !== 'string') return undefined;
  const { name, color, icon } = value;
  return {
    ...value,
    name,
    color: typeof color === 'string' ? color : undefined,
    icon: isObject(icon) && typeof icon.key === 'string' ? icon : undefined,
  };
};

/**
 * The tags a room set, completed with a tag for every level it uses. The
 * content is whatever the room's event holds: what is no tag is left out.
 */
export const makePowerLevelTags = (content: unknown, powerLevels: IPowerLevels): PowerLevelTags => {
  const powerToTags: PowerLevelTags = {};
  Object.entries(isObject(content) ? content : {}).forEach(([key, value]) => {
    const power = powerOfKey(key);
    const tag = readTag(value);
    if (power !== undefined && tag) powerToTags[power] = tag;
  });

  const powers = getUsedPowers(powerLevels);
  Array.from(powers).forEach((power) => {
    if (!powerToTags[power]) {
      powerToTags[power] = usualTag(power);
    }
  });

  return powerToTags;
};

/** The tag of a level, also of one that nothing in the room uses now. */
export const getPowerLevelTag = (
  powerLevelTags: PowerLevelTags,
  powerLevel: number
): MemberPowerTag => {
  const tag: MemberPowerTag | undefined = powerLevelTags[powerLevel];
  return tag ?? usualTag(powerLevel);
};
