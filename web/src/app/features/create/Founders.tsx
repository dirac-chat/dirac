import React, { KeyboardEvent, useId, useMemo, useRef, useState } from 'react';
import classNames from 'classnames';
import { Icon, Icons, Text } from 'folds';
import { useAccount, useStreamItems } from '../../../backend/hooks';
import type { UserRef } from '../../../backend/protocol.gen';
import { IdBeside } from '../../components/user-id';
import { nameWithId } from '../../hooks/useMembers';
import { useNamesShared } from '../../hooks/useNamesShared';
import { PersonFace } from '../preferences/faces';
import * as rows from '../preferences/rows.css';
import { useHeldEscape } from './heldEscape';
import { nameOf, suggested } from './people';
import { belongsToComposing } from '../../utils/keyboard';
import * as css from './create.css';

/** The people the account's own list of rooms knows already. */
const useKnownPeople = (): Map<string, UserRef> => {
  const rooms = useStreamItems('rooms', {}, useAccount());
  return useMemo(() => {
    const known = new Map<string, UserRef>();
    rooms.forEach((room) => room.heroes.forEach((hero) => known.set(hero.userId, hero)));
    return known;
  }, [rooms]);
};

/** Those who have the highest rights in a room beside the one who makes it. */
export function Founders({
  value,
  onChange,
  disabled,
}: {
  value: string[];
  onChange: (founders: string[]) => void;
  disabled?: boolean;
}) {
  const own = useAccount();
  const known = useKnownPeople();
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState('');
  const [at, setAt] = useState(0);
  const found = useMemo(
    () => suggested(known.values(), typed, [own, ...value]),
    [known, typed, own, value]
  );
  const active = Math.min(at, found.length - 1);
  // Below the field each has the address beside the name.
  const shared = useNamesShared(
    value.length > 0
      ? [
          ...known.values(),
          ...value.filter((userId) => !known.has(userId)).map((userId) => ({ userId })),
        ]
      : []
  );

  const type = (text: string) => {
    setTyped(text);
    setAt(0);
  };
  useHeldEscape(field, typed ? () => type('') : undefined);
  const add = (userId: string) => {
    onChange([...value, userId]);
    type('');
  };
  const onKeyDown = (evt: KeyboardEvent<HTMLInputElement>) => {
    if (belongsToComposing(evt.nativeEvent)) return;
    if (evt.key === 'Enter') {
      // It chooses a person here; it never makes the room.
      evt.preventDefault();
      if (found[active]) add(found[active].userId);
    } else if (evt.key === 'ArrowDown' || evt.key === 'ArrowUp') {
      if (found.length === 0) return;
      evt.preventDefault();
      const step = evt.key === 'ArrowDown' ? 1 : -1;
      setAt((active + step + found.length) % found.length);
    } else if (evt.key === 'Backspace' && !typed && value.length > 0) {
      onChange(value.slice(0, -1));
    }
  };

  return (
    <div className={css.Founders}>
      <Text as="span" id={`${id}name`} size="T400" className={rows.Title}>
        Founders
      </Text>
      <Text id={`${id}note`} size="T200" priority="300">
        Founders have the same permissions as you. You can only add founders during setup. No one
        can revoke their role.
      </Text>
      {value.length > 0 && (
        <div className={css.Chosen}>
          {value.map((userId) => {
            const person = known.get(userId) ?? { userId };
            const name = nameOf(person);
            return (
              <span key={userId} className={css.Person} title={userId}>
                <PersonFace
                  id={userId}
                  name={name}
                  picture={person.avatarUrl}
                  size={24}
                  round={6}
                />
                <Text as="span" size="T300" truncate>
                  {name}
                </Text>
                {shared.has(userId) && <IdBeside userId={userId} />}
                <button
                  type="button"
                  className={rows.WordRemove}
                  aria-label={`Remove ${nameWithId(name, userId, shared.has(userId))}`}
                  onClick={() => onChange(value.filter((one) => one !== userId))}
                >
                  <Icon src={Icons.Cross} size="50" />
                </button>
              </span>
            );
          })}
        </div>
      )}
      <div className={classNames(css.Field, css.FieldLow, css.FounderField)}>
        <input
          ref={field}
          className={css.Input}
          role="combobox"
          aria-labelledby={`${id}name`}
          aria-describedby={`${id}note`}
          aria-expanded={found.length > 0}
          aria-controls={`${id}list`}
          aria-autocomplete="list"
          aria-activedescendant={found[active] ? `${id}${active}` : undefined}
          placeholder="Name or @user:server"
          autoCapitalize="off"
          autoComplete="off"
          spellCheck={false}
          value={typed}
          disabled={disabled}
          onChange={(evt) => type(evt.target.value)}
          onKeyDown={onKeyDown}
        />
      </div>
      {found.length > 0 && (
        <div id={`${id}list`} role="listbox" aria-label="People" className={css.People}>
          {found.map((person, index) => (
            // The field keeps the focus, and with it the keys.
            // eslint-disable-next-line jsx-a11y/click-events-have-key-events
            <div
              key={person.userId}
              id={`${id}${index}`}
              role="option"
              tabIndex={-1}
              aria-selected={index === active}
              className={css.Suggestion}
              onMouseDown={(evt) => evt.preventDefault()}
              onClick={() => add(person.userId)}
            >
              <PersonFace
                id={person.userId}
                name={nameOf(person)}
                picture={person.avatarUrl}
                size={24}
                round={6}
              />
              <Text as="span" size="T300" truncate style={{ flexShrink: 0, maxWidth: '60%' }}>
                {nameOf(person)}
              </Text>
              <Text as="span" size="T200" className={css.Address} truncate>
                {person.userId}
              </Text>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
