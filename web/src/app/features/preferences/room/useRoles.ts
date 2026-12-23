import { useCallback, useMemo } from 'react';
import { StateEvent } from '../../../../types/matrix/room';
import { PowerLevelActions, readPowerLevel } from '../../../hooks/usePowerLevels';
import { ThemeKind, useTheme } from '../../../hooks/useTheme';
import { accessibleColor } from '../../../plugins/color';
import { useRoomCreatorsTag } from '../../../hooks/useRoomCreatorsTag';
import { Role, levelsOffered, roleFrom, roleTags } from './roles';
import { useRoomHere, useStateContent } from './room';

/** A role's color as it can be seen on the theme, as its people's names are. */
export const readable = (color: string | undefined, themeKind: ThemeKind): string | undefined =>
  color && accessibleColor(themeKind, color);

/** The roles of the room, by what it calls them. */
export const useRoles = () => {
  const { levels, founders, who } = useRoomHere();
  const content = useStateContent(StateEvent.PowerLevelTags);
  const founderTag = useRoomCreatorsTag();
  const tags = useMemo(() => roleTags(content, levels), [content, levels]);
  const has = founders.size > 0;
  const themeKind = useTheme().kind;
  const role = useCallback(
    (level: number): Role => {
      const found = roleFrom(level, tags, levels, has, founderTag);
      return { ...found, color: readable(found.color, themeKind) };
    },
    [tags, levels, has, founderTag, themeKind]
  );
  const offered = useMemo(() => levelsOffered(tags, levels, has), [tags, levels, has]);
  const own = founders.has(who.account) ? Infinity : readPowerLevel.user(levels, who.account);
  return {
    content,
    tags,
    role,
    /** The account's own level; without end for a founder. */
    own,
    offered,
    /** Who may set one of these events or do one of these things. */
    whoMay: (types: string[], actions: PowerLevelActions[] = []): string => {
      const all = [
        ...types.map((type) => readPowerLevel.state(levels, type)),
        ...actions.map((action) => readPowerLevel.action(levels, action)),
      ];
      const { level, name } = role(Math.min(...all));
      const higher = offered.some((one) => one > level && role(one).name !== name);
      return higher ? `${name} and above` : name;
    },
  };
};
