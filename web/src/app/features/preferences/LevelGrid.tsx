import React, { CSSProperties, Fragment, useId } from 'react';
import { Icon, Text } from 'folds';
import { RadioGroup, radioTab } from './controls';
import { LEVELS } from './levels';
import type { Level } from './store';
import { TABLE } from '../room-notifications/texts';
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
};

/** What notifies, and how loudly: all of it readable at one look. */
export function LevelGrid<K extends string>({
  lines,
  onChange,
}: {
  lines: GridLine<K>[];
  onChange: (kind: K, level: Level) => void;
}) {
  const id = useId();
  return (
    <div className={css.Grid} style={{ '--levels': LEVELS.length } as CSSProperties}>
      <span className={css.GridCorner} />
      {LEVELS.map(({ level, name, icon }) => (
        <span key={level} className={css.GridHead} aria-hidden>
          <Icon src={icon} size="100" />
          <Text as="span" size="T200">
            {name}
          </Text>
        </span>
      ))}
      {lines.map((line, at) => {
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
                    aria-label={name}
                    tabIndex={radioTab(checked, line.value.length !== 1, index)}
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
      <div className={css.Legend}>
        {LEVELS.map(({ level, name, icon }) => (
          <Fragment key={level}>
            <Icon src={icon} size="100" />
            <Text as="span" size="T200">
              {name}
            </Text>
            <Text as="span" size="T200" priority="300">
              {TABLE[level]}
            </Text>
          </Fragment>
        ))}
      </div>
    </div>
  );
}
