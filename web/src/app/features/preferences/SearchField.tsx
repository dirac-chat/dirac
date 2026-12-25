import React, { KeyboardEvent, RefObject } from 'react';
import { Icon, IconButton, Icons } from 'folds';
import { belongsToComposing } from '../../utils/keyboard';
import * as css from './frame.css';

/** The field over the menu that finds a setting by its words. */
export function SearchField({
  query,
  onQuery,
  onOpenFirst,
  results,
}: {
  query: string;
  onQuery: (query: string) => void;
  onOpenFirst: () => void;
  /** Where the results stand, for the arrow keys. */
  results: RefObject<HTMLElement | null>;
}) {
  const onKeyDown = (evt: KeyboardEvent) => {
    if (belongsToComposing(evt.nativeEvent)) return;
    if (evt.key === 'Enter') onOpenFirst();
    if (evt.key === 'ArrowDown') {
      const first = results.current?.querySelector<HTMLElement>('[data-result]');
      if (!first) return;
      evt.preventDefault();
      first.focus();
    }
    if (evt.key === 'Escape' && query) {
      // Clears the search; the next one leaves the settings.
      evt.stopPropagation();
      onQuery('');
    }
  };
  return (
    <div className={css.Search}>
      <div className={css.SearchField}>
        <Icon src={Icons.Search} size="100" style={{ opacity: 0.7 }} />
        <input
          className={css.SearchInput}
          value={query}
          placeholder="Find a setting"
          aria-label="Find a setting"
          enterKeyHint="go"
          autoComplete="off"
          spellCheck={false}
          onChange={(evt) => onQuery(evt.target.value)}
          onKeyDown={onKeyDown}
        />
        {query && (
          <IconButton
            size="300"
            radii="300"
            variant="SurfaceVariant"
            fill="None"
            onClick={() => onQuery('')}
            aria-label="Clear the search"
          >
            <Icon src={Icons.Cross} size="50" />
          </IconButton>
        )}
      </div>
    </div>
  );
}

/** Up and Down go through the results, and from the first back to the field. */
export const onResultKeys = (evt: KeyboardEvent<HTMLElement>) => {
  if (evt.key !== 'ArrowDown' && evt.key !== 'ArrowUp') return;
  evt.preventDefault();
  const menu = evt.currentTarget.closest('[data-settings-menu]');
  const results = Array.from(menu?.querySelectorAll<HTMLElement>('[data-result]') ?? []);
  const next = results.indexOf(evt.currentTarget) + (evt.key === 'ArrowDown' ? 1 : -1);
  if (next < 0) menu?.querySelector<HTMLElement>('input')?.focus();
  else results[next]?.focus();
};
