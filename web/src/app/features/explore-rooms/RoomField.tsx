import React, { FormEvent, useRef } from 'react';
import { Icon, IconButton, Icons } from 'folds';
import { Act } from '../../components/act';
import * as css from './explore.css';

/** The one field of the page: it searches the open tab, and takes a room's address. */
export function RoomField({
  within,
  phone,
  typed,
  searched,
  onType,
  onSearch,
}: {
  /** Where it searches: "rooms on harbor.example". */
  within: string;
  phone: boolean;
  typed: string;
  /** What is searched for now. */
  searched: string;
  onType: (text: string) => void;
  onSearch: (term: string) => void;
}) {
  const field = useRef<HTMLInputElement>(null);
  const words = `Find ${within}, or paste an address`;
  const submit = (evt: FormEvent) => {
    evt.preventDefault();
    // On a phone the keyboard would cover what is found.
    if (phone) field.current?.blur();
    onSearch(typed.trim());
  };
  return (
    <form role="search" onSubmit={submit}>
      {/* eslint-disable-next-line jsx-a11y/label-has-associated-control */}
      <label className={css.Find}>
        <Icon src={Icons.Search} size="100" />
        <input
          ref={field}
          className={css.Input}
          name="searchInput"
          aria-label={words}
          placeholder={phone ? `Find ${within}` : words}
          autoCapitalize="none"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="search"
          value={typed}
          onChange={(evt) => onType(evt.target.value)}
        />
        <span className={css.FindEnd}>
          {typed.trim() !== searched && <Act submit>Search</Act>}
          {typed && (
            <IconButton
              type="button"
              size="300"
              radii="300"
              variant="SurfaceVariant"
              aria-label="Clear"
              onClick={() => {
                onType('');
                if (searched) onSearch('');
                field.current?.focus();
              }}
            >
              <Icon src={Icons.Cross} size="100" />
            </IconButton>
          )}
        </span>
      </label>
    </form>
  );
}
