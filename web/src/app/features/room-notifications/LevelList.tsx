import React, { useId } from 'react';
import { Icon, IconSrc, Text } from 'folds';
import { RadioGroup, radioTab } from '../preferences/controls';
import { iconOf } from '../preferences/levels';
import * as levels from '../preferences/levels.css';
import * as rows from '../preferences/rows.css';
import type { NotifyGroup } from './useRoomNotifications';
import type { Level } from '../preferences/store';
import * as css from './notifications.css';

/** What an option of the menu is known by there, in front of it here; filled while it holds. */
export function OptionIcon({ src, filled }: { src: IconSrc; filled: boolean }) {
  return (
    <Icon
      size="200"
      src={src}
      filled={filled}
      data-on={filled || undefined}
      className={css.OptionIcon}
    />
  );
}

/**
 * The choices of a group under each other, each with what it does. As in the
 * menu and in the rows of the settings, a line begins with what it is and ends
 * with whether it holds.
 */
export function LevelList({
  group,
  disabled,
  onChoose,
}: {
  group: NotifyGroup;
  disabled?: boolean;
  onChoose: (level: Level | undefined) => void;
}) {
  const id = useId();
  return (
    <div className={css.Group}>
      <Text as="span" size="T200" className={css.GroupName} aria-hidden>
        {group.name}
      </Text>
      <RadioGroup label={group.name}>
        {group.options.map(({ level, name, now, does, chosen }) => {
          const words = now ? `${name}, now ${now}` : name;
          const doesId = `${id}-${level ?? 'usual'}`;
          return (
            <button
              key={name}
              type="button"
              role="radio"
              className={css.Option}
              aria-checked={chosen}
              aria-label={words}
              aria-describedby={doesId}
              tabIndex={radioTab(chosen)}
              disabled={disabled}
              onClick={() => !chosen && onChoose(level)}
            >
              <OptionIcon src={iconOf(level)} filled={chosen} />
              <span className={css.OptionWords}>
                <Text as="span" size="T400" className={rows.Title}>
                  {words}
                </Text>
                <Text as="span" id={doesId} size="T200" priority="300" className={rows.Tight}>
                  {does}
                </Text>
              </span>
              <span className={levels.Dot} data-on={chosen || undefined} />
            </button>
          );
        })}
      </RadioGroup>
    </div>
  );
}
