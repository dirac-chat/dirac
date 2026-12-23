import React, { CSSProperties, Fragment, useId } from 'react';
import { Icon, Icons, Text } from 'folds';
import { RadioGroup, radioTab } from './controls';
import { LEVELS, levelName } from './levels';
import type { Level } from './store';
import * as rows from './rows.css';
import * as css from './levels.css';

export type GridLine<K extends string> = {
  /** The lines of a group stand under its heading. */
  group?: string;
  kind: K;
  name: string;
  note?: string;
  /** What is chosen; two while what the line joins is set apart. */
  value: Level[];
  /** What holds while nothing is chosen in this line. */
  usual?: Level;
};

/** What notifies, and how loudly: all of it readable at one look. */
export function LevelGrid<K extends string>({
  lines,
  withUsual,
  disabled,
  onChange,
}: {
  lines: GridLine<K>[];
  /** Adds the column that leaves the choice to the account. */
  withUsual?: boolean;
  /** Shows what is chosen, without a say for as long as something else holds. */
  disabled?: boolean;
  onChange: (kind: K, level: Level | undefined) => void;
}) {
  const id = useId();
  const columns = LEVELS.length + (withUsual ? 1 : 0);
  return (
    <div
      className={withUsual ? css.GridWithUsual : css.Grid}
      style={{ '--levels': columns } as CSSProperties}
      data-disabled={disabled || undefined}
    >
      <span className={css.GridCorner} />
      {withUsual && (
        <span className={css.GridHead} aria-hidden>
          <Icon src={Icons.User} size="100" />
          <Text as="span" size="T200">
            Usual
          </Text>
        </span>
      )}
      {LEVELS.map(({ level, name, icon, note }) => (
        <span key={level} className={css.GridHead} title={note} aria-hidden>
          <Icon src={icon} size="100" />
          <Text as="span" size="T200">
            {name}
          </Text>
        </span>
      ))}
      {lines.map((line, at) => {
        const usual = withUsual && line.value.length === 0;
        const noteId = line.note ? `${id}${line.kind}` : undefined;
        return (
          <Fragment key={line.kind}>
            {line.group && line.group !== lines[at - 1]?.group && (
              <Text as="span" size="T200" className={css.GridGroup}>
                {line.group}
              </Text>
            )}
            <RadioGroup
              label={line.group ? `${line.group} ${line.name}` : line.name}
              describedBy={noteId}
              className={css.GridLine}
            >
              <span className={css.GridName}>
                <Text as="span" size="T400" className={rows.Title}>
                  {line.name}
                </Text>
                {line.note && (
                  <Text as="span" id={noteId} size="T200" priority="300">
                    {line.note}
                  </Text>
                )}
              </span>
              {withUsual && (
                <button
                  type="button"
                  role="radio"
                  className={css.GridCell}
                  aria-checked={usual}
                  aria-label={line.usual ? `As usual, now ${levelName(line.usual)}` : 'As usual'}
                  tabIndex={radioTab(!!usual)}
                  disabled={disabled}
                  onClick={() => !usual && onChange(line.kind, undefined)}
                >
                  <span className={css.Dot} />
                </button>
              )}
              {LEVELS.map(({ level, name }, index) => {
                const chosen = line.value.includes(level);
                const checked = chosen && line.value.length === 1;
                return (
                  <button
                    key={level}
                    type="button"
                    role="radio"
                    className={css.GridCell}
                    aria-checked={checked}
                    data-half={(chosen && !checked) || undefined}
                    data-usual={(usual && line.usual === level) || undefined}
                    aria-label={name}
                    tabIndex={radioTab(checked, !usual && line.value.length !== 1, index)}
                    disabled={disabled}
                    onClick={() => !checked && onChange(line.kind, level)}
                  >
                    <span className={css.Dot} />
                  </button>
                );
              })}
            </RadioGroup>
          </Fragment>
        );
      })}
      <Text as="span" size="T200" priority="300" className={css.GridNote}>
        With Mark, only the room list shows it.
      </Text>
    </div>
  );
}
