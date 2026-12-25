import React, { KeyboardEvent, ReactNode, useEffect, useId, useRef, useState } from 'react';
import classNames from 'classnames';
import { Icon, Icons, Spinner, Text } from 'folds';
import { useAccount } from '../../../backend/hooks';
import { touchFocusUi } from '../../utils/touchFocusGuard';
import { useHeldEscape } from '../create/heldEscape';
import { IdBeside } from '../../components/user-id';
import { nameWithId } from '../../hooks/useMembers';
import { PersonFace } from '../preferences/faces';
import * as rows from '../preferences/rows.css';
import { Person, wordsOf } from './people';
import type { Finder } from './usePeopleFinder';
import { belongsToComposing } from '../../utils/keyboard';
import * as css from './finder.css';

/** What a row says of someone, and whether they can be picked. */
export type Standing = {
  /** At the row's end: "Open chat", "Joined". */
  words?: string;
  closed?: boolean;
  /** Among those picked; only where several can be. */
  picked?: boolean;
};

type PeopleFinderProps = {
  finder: Finder;
  label: string;
  standing: (person: Person) => Standing;
  onPick: (person: Person) => void;
  /** Those picked, shown in the field; absent where a pick ends the search. */
  chosen?: Person[];
  onDrop?: (person: Person) => void;
  /** Those whose name does not tell who they are (`useNamesShared`). */
  shared?: ReadonlySet<string>;
};

type Entry = { key: string; person?: Person; standing?: Standing };

/** A field for a name or an address, and under it everyone it can mean. */
export function PeopleFinder({
  finder,
  label,
  standing,
  onPick,
  chosen,
  onDrop,
  shared,
}: PeopleFinderProps) {
  const own = useAccount();
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const [at, setAt] = useState<string>();
  const { typed, type, address, known, others, lookUp, server, looking, problem } = finder;
  const words = wordsOf(typed);
  const many = chosen !== undefined;

  useEffect(() => {
    if (!touchFocusUi()) field.current?.focus({ preventScroll: true });
  }, []);

  const write = (text: string) => {
    type(text);
    setAt(undefined);
  };
  useHeldEscape(field, typed ? () => write('') : undefined);

  const entryOf = (person: Person): Entry => ({
    key: person.userId,
    person,
    standing:
      person.userId === own ? { words: 'You', closed: true, picked: false } : standing(person),
  });
  const groups = [
    { name: 'This address', entries: address ? [entryOf(address)] : [] },
    { name: words ? 'People you know' : 'Lately', entries: known.map(entryOf) },
    { name: `Others on ${server}`, entries: (others ?? []).map(entryOf) },
  ].filter(({ entries }) => entries.length > 0);
  const people = groups.flatMap(({ entries }) => entries);
  const open = people.filter((entry) => !entry.standing?.closed);
  // The keys go through what can be picked, and then to the server's line.
  const stops: Entry[] = lookUp ? [...open, { key: 'server' }] : open;
  const active = stops.findIndex(({ key }) => key === at);
  const nobody = people.length === 0 && words !== '' && address === undefined;

  const pick = (entry: Entry | undefined) => {
    if (!entry) return;
    if (!entry.person) lookUp?.();
    else if (!entry.standing?.closed) onPick(entry.person);
  };
  const go = (step: 1 | -1) => {
    // Before the first and after the last the keys are back in the field.
    const next = active + step;
    const index = next < -1 ? stops.length - 1 : next;
    const stop = stops[index];
    setAt(stop?.key);
    if (stop) document.getElementById(`${id}${stop.key}`)?.scrollIntoView({ block: 'nearest' });
  };
  const onKeyDown = (evt: KeyboardEvent<HTMLInputElement>) => {
    if (belongsToComposing(evt.nativeEvent)) return;
    if (evt.key === 'Enter') {
      evt.preventDefault();
      // Held down it would go on to what the pick leads to.
      if (!evt.repeat) pick(stops[active] ?? stops.find((one) => !one.standing?.picked));
    } else if (evt.key === 'ArrowDown' || evt.key === 'ArrowUp') {
      evt.preventDefault();
      go(evt.key === 'ArrowDown' ? 1 : -1);
    } else if (evt.key === 'Escape' && typed) {
      evt.preventDefault();
      evt.stopPropagation();
      write('');
    } else if (evt.key === 'Backspace' && !typed && chosen?.length) {
      onDrop?.(chosen[chosen.length - 1]);
    }
  };

  const option = (entry: Entry, className: string, children: ReactNode) => (
    // The field keeps the focus, and with it the keys.
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events
    <div
      key={entry.key}
      id={`${id}${entry.key}`}
      role="option"
      tabIndex={-1}
      className={className}
      data-active={entry.key === at || undefined}
      aria-selected={many && entry.person ? !!entry.standing?.picked : entry.key === at}
      aria-disabled={entry.standing?.closed || undefined}
      onMouseDown={(evt) => evt.preventDefault()}
      onClick={() => pick(entry)}
    >
      {children}
    </div>
  );

  return (
    <div className={css.Finder}>
      {/* A press beside the words goes into the field. */}
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions */}
      <div className={css.Field} onClick={() => field.current?.focus()}>
        <Icon src={Icons.Search} size="100" className={css.FieldSign} />
        {chosen?.map((person) => (
          <span key={person.userId} className={css.Chosen} title={person.userId}>
            <PersonFace
              id={person.userId}
              name={person.name}
              picture={person.picture}
              size={20}
              round={5}
            />
            <Text as="span" size="T300" truncate>
              {person.name}
            </Text>
            {shared?.has(person.userId) && <IdBeside userId={person.userId} />}
            <button
              type="button"
              className={rows.WordRemove}
              aria-label={`Remove ${nameWithId(
                person.name,
                person.userId,
                !!shared?.has(person.userId)
              )}`}
              onClick={(evt) => {
                evt.stopPropagation();
                onDrop?.(person);
                if (!touchFocusUi()) field.current?.focus();
              }}
            >
              <Icon src={Icons.Cross} size="50" />
            </button>
          </span>
        ))}
        <input
          ref={field}
          className={css.Input}
          role="combobox"
          aria-label={label}
          aria-expanded={stops.length > 0}
          aria-controls={`${id}list`}
          aria-autocomplete="list"
          aria-activedescendant={active >= 0 ? `${id}${at}` : undefined}
          placeholder={chosen?.length ? 'Another name' : 'Name, or address like @user:server'}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint={many ? 'done' : 'go'}
          value={typed}
          onChange={(evt) => write(evt.target.value)}
          onKeyDown={onKeyDown}
        />
        {typed && (
          <button
            type="button"
            className={css.Clear}
            aria-label="Clear"
            onClick={() => {
              write('');
              field.current?.focus();
            }}
          >
            <Icon src={Icons.Cross} size="100" />
          </button>
        )}
      </div>
      <div
        id={`${id}list`}
        role="listbox"
        aria-label="People"
        aria-multiselectable={many || undefined}
        className={css.List}
      >
        {groups.map(({ name, entries }) => (
          <div key={name} role="group" aria-label={name}>
            <Text as="h3" size="L400" className={css.GroupName} aria-hidden>
              {name}
            </Text>
            {entries.map((entry) => {
              const { person, standing: stands } = entry;
              if (!person) return null;
              return option(
                entry,
                css.Row,
                <>
                  <PersonFace
                    id={person.userId}
                    name={person.name}
                    picture={person.picture}
                    size={36}
                    round={9}
                  />
                  <span className={css.RowWords}>
                    <Text as="span" className={css.Name} truncate>
                      {person.name}
                    </Text>
                    <Text as="span" size="T200" priority="300" truncate>
                      {person.userId}
                    </Text>
                  </span>
                  {stands?.words && (
                    <Text as="span" size="T200" className={css.Words}>
                      {stands.words}
                    </Text>
                  )}
                  {many && !stands?.words && (
                    <span className={css.Tick} data-on={!!stands?.picked}>
                      {stands?.picked && <Icon src={Icons.Check} size="50" />}
                    </span>
                  )}
                </>
              );
            })}
          </div>
        ))}
        {lookUp &&
          option(
            { key: 'server' },
            css.Row,
            <>
              <span className={css.LookSign}>
                {looking ? <Spinner size="200" /> : <Icon src={Icons.Search} size="200" />}
              </span>
              <Text as="span" size="T300" className={css.LookWords} data-look-up>
                {`Look for “${words}” on ${server}`}
              </Text>
            </>
          )}
      </div>
      <div role="status">
        {nobody && !looking && !problem && (
          <Text size="T300" className={css.Nobody}>
            {others ? `Nobody found here or on ${server}` : 'Nobody found'}
          </Text>
        )}
        {problem && (
          <Text size="T300" className={classNames(css.Nobody, css.Problem)}>
            {`${server} did not answer. ${problem}`}
          </Text>
        )}
      </div>
    </div>
  );
}
