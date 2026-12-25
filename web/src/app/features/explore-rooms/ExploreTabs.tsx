import React, {
  FormEvent,
  KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Icon, Icons, Text } from 'folds';
import { Act } from '../../components/act';
import { tidyServerName } from './serverNames';
import type { Tab } from './tabs';
import * as css from './explore.css';

export const PANEL_ID = 'explore-rooms-panel';
export const tabElementId = (id: string) => `explore-tab ${id}`.replace(/\s/g, '-');

/** How far a tab in view keeps from the ends of the row, where arrows stand. */
const CLEAR_PX = 60;

type ExploreTabsProps = {
  tabs: readonly Tab[];
  chosen: string;
  onOpen: (tab: Tab) => void;
  onTakeAway: (tab: Tab) => void;
  /** Opens the tab of a server, adding it when it has none; answers the tab's ID. */
  onAdd: (server: string) => string;
};

function AddServer({ onAdd, onCancel }: { onAdd: (server: string) => void; onCancel: () => void }) {
  const [typed, setTyped] = useState('');
  const [refused, setRefused] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => field.current?.focus(), []);

  const submit = (evt: FormEvent) => {
    evt.preventDefault();
    const server = tidyServerName(typed);
    if (server) onAdd(server);
    else setRefused(true);
  };
  return (
    <form className={css.AddForm} onSubmit={submit}>
      {/* eslint-disable-next-line jsx-a11y/label-has-associated-control */}
      <label className={css.NameField}>
        <input
          ref={field}
          className={css.Input}
          name="serverInput"
          aria-label="Server name"
          placeholder="Server name"
          aria-invalid={refused || undefined}
          inputMode="url"
          autoCapitalize="none"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          value={typed}
          onChange={(evt) => {
            setTyped(evt.target.value);
            setRefused(false);
          }}
          onKeyDown={(evt) => {
            if (evt.key !== 'Escape') return;
            evt.stopPropagation();
            onCancel();
          }}
        />
      </label>
      <Act submit tone="Primary">
        <span aria-live="polite">{refused ? 'Invalid name' : 'Add'}</span>
      </Act>
      <Act onClick={onCancel}>Cancel</Act>
    </form>
  );
}

/**
 * The places whose rooms can be looked at, in one row. Going through the tabs
 * with the keys opens none of them: each one opened asks a server.
 */
export function ExploreTabs({ tabs, chosen, onOpen, onTakeAway, onAdd }: ExploreTabsProps) {
  const list = useRef<HTMLDivElement>(null);
  const plus = useRef<HTMLButtonElement>(null);
  const [adding, setAdding] = useState(false);
  const [beyond, setBeyond] = useState({ before: false, after: false });
  /** What gets the focus once it is there: a tab, by its ID, or the plus. */
  const focusNext = useRef<{ tab?: string }>(undefined);

  const elementOf = useCallback(
    (id: string) => list.current?.querySelector<HTMLElement>(`#${CSS.escape(tabElementId(id))}`),
    []
  );

  const look = useCallback(() => {
    const row = list.current;
    if (!row) return;
    const before = row.scrollLeft > 1;
    const after = row.scrollLeft < row.scrollWidth - row.clientWidth - 1;
    setBeyond((last) =>
      last.before === before && last.after === after ? last : { before, after }
    );
  }, []);

  const reveal = useCallback(
    (id: string) => {
      const row = list.current;
      const box = elementOf(id)?.parentElement;
      if (!row || !box) return;
      const window = row.getBoundingClientRect();
      const { left, right } = box.getBoundingClientRect();
      // One wider than the row shows its beginning.
      const short = Math.min(CLEAR_PX, Math.max(0, (window.width - (right - left)) / 2));
      if (left < window.left + short) row.scrollLeft -= window.left + short - left;
      else if (right > window.right - short) row.scrollLeft += right - (window.right - short);
      look();
    },
    [elementOf, look]
  );

  const names = tabs.map(({ id }) => id).join('\n');
  useLayoutEffect(() => {
    reveal(chosen);
    const row = list.current;
    if (!row) return undefined;
    const observer = new ResizeObserver(() => reveal(chosen));
    observer.observe(row);
    return () => observer.disconnect();
  }, [reveal, chosen, names]);

  useEffect(() => {
    const next = focusNext.current;
    if (!next || adding) return;
    const element = next.tab === undefined ? plus.current : elementOf(next.tab);
    if (!element) return;
    focusNext.current = undefined;
    element.focus({ preventScroll: true });
  });

  const focusTab = (index: number) => {
    const tab = tabs[(index + tabs.length) % tabs.length];
    elementOf(tab.id)?.focus({ preventScroll: true });
    reveal(tab.id);
  };

  const takeAway = (tab: Tab, index: number) => {
    // The open one leads to the first tab; another, to the one before it.
    focusNext.current = { tab: tab.id === chosen ? tabs[0].id : tabs[index - 1].id };
    onTakeAway(tab);
  };

  const handleKey = (evt: KeyboardEvent, tab: Tab, index: number) => {
    if (evt.altKey || evt.ctrlKey || evt.metaKey || evt.shiftKey) return;
    if (evt.key === 'ArrowRight') focusTab(index + 1);
    else if (evt.key === 'ArrowLeft') focusTab(index - 1);
    else if (evt.key === 'Home') focusTab(0);
    else if (evt.key === 'End') focusTab(tabs.length - 1);
    else if (evt.key === 'Delete' && tab.removable) takeAway(tab, index);
    else return;
    evt.preventDefault();
  };

  const scrollRow = (direction: 1 | -1) => {
    const row = list.current;
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    row?.scrollBy({
      left: direction * row.clientWidth * 0.7,
      behavior: calm ? 'auto' : 'smooth',
    });
  };

  return (
    <div className={css.Tabs} data-no-swipe>
      <div className={css.TabsBeside} data-adding={adding}>
        <div className={css.TabsWindow}>
          <div
            ref={list}
            role="tablist"
            aria-label="Servers"
            className={css.TabList}
            data-before={beyond.before}
            data-after={beyond.after}
            onScroll={look}
          >
            {tabs.map((tab, index) => {
              const open = tab.id === chosen;
              return (
                <div key={tab.id} role="presentation" className={css.TabBox} data-chosen={open}>
                  <button
                    type="button"
                    role="tab"
                    id={tabElementId(tab.id)}
                    className={css.Tab}
                    aria-selected={open}
                    aria-controls={PANEL_ID}
                    aria-keyshortcuts={tab.removable && 'Delete'}
                    tabIndex={open ? 0 : -1}
                    onClick={() => onOpen(tab)}
                    onKeyDown={(evt) => handleKey(evt, tab, index)}
                  >
                    {tab.own && <Icon src={Icons.Home} size="100" filled={open} />}
                    {tab.place.suggested && <Icon src={Icons.Bulb} size="100" filled={open} />}
                    <Text as="span" size="T300" className={css.TabName}>
                      {tab.name}
                    </Text>
                    {tab.own && (
                      <span className={css.Tag}>
                        <Text as="span" size="T200">
                          Yours
                        </Text>
                      </span>
                    )}
                  </button>
                  {open && tab.removable && (
                    <button
                      type="button"
                      className={css.TakeAway}
                      aria-label={`Remove ${tab.name}`}
                      tabIndex={-1}
                      onClick={() => takeAway(tab, index)}
                    >
                      <Icon src={Icons.Cross} size="50" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          {/* For a pointer alone: the keys go through the tabs themselves. */}
          {beyond.before && (
            <button
              type="button"
              className={css.ScrollBack}
              aria-hidden
              tabIndex={-1}
              onClick={() => scrollRow(-1)}
            >
              <Icon src={Icons.ChevronLeft} size="100" />
            </button>
          )}
          {beyond.after && (
            <button
              type="button"
              className={css.ScrollOn}
              aria-hidden
              tabIndex={-1}
              onClick={() => scrollRow(1)}
            >
              <Icon src={Icons.ChevronRight} size="100" />
            </button>
          )}
        </div>
      </div>
      {adding ? (
        <AddServer
          onAdd={(server) => {
            focusNext.current = { tab: onAdd(server) };
            setAdding(false);
          }}
          onCancel={() => {
            focusNext.current = {};
            setAdding(false);
          }}
        />
      ) : (
        <button
          ref={plus}
          type="button"
          className={css.Add}
          aria-label="Add server"
          onClick={() => setAdding(true)}
        >
          <Icon src={Icons.Plus} size="100" />
          <Text as="span" size="T300" className={css.AddWords}>
            Add server
          </Text>
        </button>
      )}
    </div>
  );
}
