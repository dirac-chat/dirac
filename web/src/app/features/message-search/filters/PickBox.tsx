import React, {
  KeyboardEvent,
  MouseEvent,
  MouseEventHandler,
  ReactNode,
  Ref,
  RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Chip, Icon, IconButton, Icons, Menu, Text, toRem } from 'folds';
import { PopOut } from '../../../components/popout';
import { IdBeside } from '../../../components/user-id';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { useInDrawer } from '../../../components/drawer/Drawer';
import { takeEscape } from '../../../utils/escapeTaken';
import { useSearchHost } from './SearchHost';
import { Choice, Place, chosenFrom, pickIn, placeOf } from './pickOrder';
import { belongsToComposing } from '../../../utils/keyboard';
import * as css from './pick.css';

/** What opens a box in place of a chip: a row of the search bar's menu. */
export type PickerTrigger = (box: {
  onOpen: MouseEventHandler<HTMLButtonElement>;
  open: boolean;
  /** How many are ticked in the open box: the row counts along. */
  count?: number;
}) => ReactNode;

/** The search bar's menu, beside which its boxes stand. */
export const FILTER_MENU = 'header-search-filters';
const BOX = '[data-testid=search-pick]';

const rowsOf = (box: HTMLElement): HTMLElement[] =>
  Array.from(box.querySelectorAll<HTMLElement>('[data-pick-row]'));

/**
 * What has the focus in a box that opened: its field, or its first row. In a
 * sheet nothing: there the list is seen before a keyboard covers it.
 */
const firstOf = (): HTMLElement | false => {
  const box = document.querySelector<HTMLElement>(BOX);
  if (!box || box.closest('[data-vaul-drawer]')) return false;
  return box.querySelector('input') ?? rowsOf(box)[0] ?? false;
};

/**
 * A chip, or a row of the search bar's menu (`trigger`), and the box it opens:
 * beside the menu, below the chip, or as a sheet under a finger.
 */
export function Picker({
  title,
  trigger,
  count,
  children,
}: {
  title: string;
  trigger?: PickerTrigger;
  count?: number;
  children: (close: () => void) => ReactNode;
}) {
  const [place, setPlace] = useState<Place>();
  // Closing lets go of the focus first, then gives it back, then takes the box
  // away: a focus that was lost on the way would close the menu as well.
  const [leaving, setLeaving] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const close = useCallback(() => setLeaving(true), []);
  const closed = useCallback(() => {
    opener.current?.focus({ preventScroll: true });
    opener.current = null;
    setPlace(undefined);
    setLeaving(false);
  }, []);
  useEffect(() => {
    if (leaving) closed();
  }, [leaving, closed]);
  const onOpen = (evt: MouseEvent<HTMLButtonElement>) => {
    const from = evt.currentTarget;
    opener.current = from;
    const menu = trigger && from.closest(`[data-testid=${FILTER_MENU}]`);
    setPlace(placeOf(from.getBoundingClientRect(), window, menu?.getBoundingClientRect()));
  };
  return (
    <PopOut
      anchor={place?.anchor}
      position={place?.position}
      align="Start"
      offset={6}
      // The menu beside the box takes clicks: another of its rows opens at once.
      style={trigger && { pointerEvents: 'none' }}
      content={
        <FocusTrap
          active={!leaving}
          focusTrapOptions={{
            initialFocus: firstOf,
            returnFocusOnDeactivate: false,
            onDeactivate: closed,
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            // The box's own keys say what Escape does.
            escapeDeactivates: false,
          }}
        >
          <Menu
            variant="Surface"
            role="dialog"
            aria-label={title}
            className={css.Box}
            style={{
              [css.BOX_HEIGHT as string]: toRem(place?.maxHeight ?? 0),
              pointerEvents: 'auto',
            }}
            data-testid="search-pick"
            // The search bar would take the focus for a click it hears of.
            onClick={(evt: MouseEvent) => evt.stopPropagation()}
          >
            {children(close)}
          </Menu>
        </FocusTrap>
      }
    >
      {trigger ? (
        trigger({ onOpen, open: !!place, count: place && count })
      ) : (
        <Chip
          variant="SurfaceVariant"
          radii="Pill"
          aria-haspopup="dialog"
          aria-expanded={!!place}
          before={<Icon size="100" src={Icons.PlusCircle} />}
          onClick={onOpen}
        >
          <Text size="T200">{title}</Text>
        </Chip>
      )}
    </PopOut>
  );
}

/**
 * What stands in the box, and its keys: the arrows go through the rows, a
 * letter typed on a row goes to the field, Escape closes.
 */
export function PickFrame({
  title,
  onClose,
  fields,
  children,
}: {
  title: string;
  onClose: () => void;
  /** What the list is searched with, always in sight. */
  fields?: ReactNode;
  children: ReactNode;
}) {
  const sheet = useInDrawer();
  const frame = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);

  // A sheet does not shrink as words narrow the list: the field would move.
  useLayoutEffect(() => {
    const box = frame.current;
    if (!sheet || !box) return undefined;
    let height = 0;
    const observer = new ResizeObserver(() => {
      if (box.offsetHeight <= height) return;
      height = box.offsetHeight;
      box.style.minHeight = `${height}px`;
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [sheet]);

  const back = () => (field.current ?? frame.current?.querySelector('input'))?.focus();
  const onKeyDown = (evt: KeyboardEvent<HTMLDivElement>) => {
    if (belongsToComposing(evt.nativeEvent)) return;
    if (evt.key === 'Escape') {
      takeEscape(evt.nativeEvent);
      evt.stopPropagation();
      // A sheet closes itself.
      if (!sheet) onClose();
      return;
    }
    const rows = rowsOf(evt.currentTarget);
    if (rows.length === 0) return;
    const at = rows.indexOf(evt.target as HTMLElement);
    if (evt.key === 'ArrowDown' || evt.key === 'ArrowUp') {
      evt.preventDefault();
      evt.stopPropagation();
      const next = at + (evt.key === 'ArrowDown' ? 1 : -1);
      if (next >= 0) rows[Math.min(next, rows.length - 1)].focus();
      else if (at >= 0) back();
    } else if (
      at >= 0 &&
      evt.key.length === 1 &&
      evt.key !== ' ' &&
      !evt.ctrlKey &&
      !evt.metaKey &&
      !evt.altKey
    ) {
      back();
    }
  };
  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <div
      ref={frame}
      className={css.Frame}
      onKeyDown={onKeyDown}
      onFocus={(evt) => {
        if (evt.target instanceof HTMLInputElement) field.current = evt.target;
      }}
    >
      {(sheet || fields) && (
        <div className={css.Head}>
          {sheet && (
            <Text as="h2" size="H4">
              {title}
            </Text>
          )}
          {fields}
        </div>
      )}
      {children}
    </div>
  );
}

/**
 * What is ticked in an open box. It counts when the box closes, however that
 * happens: three people ticked are one search and not three.
 */
export const useChoice = (
  chosen: string[],
  onChange: (next?: string[]) => void,
  onCount: (count?: number) => void
) => {
  const host = useSearchHost();
  const [choice, setChoice] = useState<Choice>(() => chosenFrom(chosen));
  const latest = useRef({ before: chosen, now: choice.chosen, onChange, onCount });
  latest.current = { ...latest.current, now: choice.chosen, onChange, onCount };
  useLayoutEffect(() => onCount(choice.chosen.length), [choice, onCount]);
  useLayoutEffect(
    () => () => {
      if (host && !host.current) return;
      const { before, now, onChange: change, onCount: say } = latest.current;
      say(undefined);
      const same = now.length === before.length && now.every((key) => before.includes(key));
      if (!same) change(now.length > 0 ? now : undefined);
    },
    [host]
  );
  const pick = (key: string, typed: boolean) => setChoice((was) => pickIn(was, key, typed));
  return { ...choice, pick };
};

export type InField = {
  key: string;
  name: string;
  /** Of somebody whose name does not tell who it is: beside it. */
  userId?: string;
  picture?: ReactNode;
  /** The picture says it all. */
  bare?: boolean;
};

/** The field a box is searched with; what was put into it stands in it. */
export function PickField({
  label,
  placeholder,
  asked,
  onAsked,
  held = [],
  onOut,
  onClose,
  onFocus,
}: {
  label: string;
  placeholder: string;
  asked: string;
  onAsked: (asked: string) => void;
  held?: InField[];
  onOut?: (key: string) => void;
  onClose: () => void;
  onFocus?: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const clear = useRef(onAsked);
  clear.current = onAsked;
  // Escape takes the words first. A sheet hears of the key before the field
  // does, and would close.
  const words = asked !== '';
  useEffect(() => {
    if (!words) return undefined;
    const onKey = (evt: globalThis.KeyboardEvent) => {
      if (evt.key !== 'Escape' || evt.isComposing || evt.target !== input.current) return;
      takeEscape(evt);
      evt.preventDefault();
      evt.stopPropagation();
      clear.current('');
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [words]);

  const pickFirst = () => {
    const box = input.current?.closest<HTMLElement>(BOX);
    const first = box && rowsOf(box)[0];
    // Enter adds, and never takes out what is chosen already.
    if (first?.getAttribute('aria-checked') === 'false') first.click();
    else if (first) onAsked('');
  };
  return (
    // A click beside the text goes to the field, as in any field.
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
    <div
      className={css.Field}
      onClick={(evt) => {
        if (!(evt.target as Element).closest('button')) input.current?.focus();
      }}
    >
      <Icon size="100" src={Icons.Search} className={css.FieldSign} />
      {held.map((one) => (
        <span key={one.key} className={css.InField} title={one.bare ? one.name : undefined}>
          {one.picture}
          {!one.bare && (
            <Text as="span" size="T300" truncate>
              {one.name}
            </Text>
          )}
          {one.userId && <IdBeside userId={one.userId} />}
          <button
            type="button"
            aria-label={`Remove ${one.userId ? `${one.name} (${one.userId})` : one.name}`}
            className={css.OutOfField}
            onClick={() => {
              onOut?.(one.key);
              input.current?.focus();
            }}
          >
            <Icon size="50" src={Icons.Cross} />
          </button>
        </span>
      ))}
      <input
        ref={input}
        className={css.Input}
        value={asked}
        placeholder={placeholder}
        aria-label={label}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        onFocus={onFocus}
        onChange={(evt) => onAsked(evt.target.value)}
        onKeyDown={(evt) => {
          if (belongsToComposing(evt.nativeEvent)) return;
          if (evt.key === 'Enter') {
            evt.preventDefault();
            // Held down, it would go on to what comes after.
            if (evt.repeat) return;
            if (asked.trim()) pickFirst();
            else onClose();
          } else if (evt.key === 'Backspace' && !asked && held.length > 0) {
            onOut?.(held[held.length - 1].key);
          }
        }}
      />
      {asked && (
        <IconButton
          type="button"
          size="300"
          radii="300"
          variant="SurfaceVariant"
          fill="None"
          aria-label="Clear"
          onClick={() => {
            onAsked('');
            input.current?.focus();
          }}
        >
          <Icon size="100" src={Icons.Cross} />
        </IconButton>
      )}
    </div>
  );
}

export type PickRowData = {
  key: string;
  title: string;
  /** Said below the title, small. */
  sub?: string;
  /** A picture, 36 pixels wide; or, in a short row, a sign. */
  picture: ReactNode;
  short?: boolean;
  says?: string;
  picked: boolean;
  onPick: () => void;
};
export type PickRows = { heading?: string; rows: PickRowData[] };

/** For a list, and which of its rows are on screen or were scrolled past, by key. */
export const useInSight = (): [RefObject<HTMLDivElement | null>, () => string[]] => {
  const list = useRef<HTMLDivElement>(null);
  const inSight = useCallback(() => {
    if (!list.current) return [];
    const end = Math.min(list.current.getBoundingClientRect().bottom, window.innerHeight);
    return rowsOf(list.current)
      .filter((row) => row.getBoundingClientRect().top < end)
      .map((row) => row.dataset.pickRow ?? '');
  }, []);
  return [list, inSight];
};

const PART = 60;

/** The rows, with what is wrong beside them and never instead of them. */
export function PickList({
  list,
  groups,
  nothing,
  loading,
  coming,
  failed,
}: {
  list?: Ref<HTMLDivElement>;
  groups: PickRows[];
  nothing?: string;
  /** Nothing is known yet, not even that there is nothing. */
  loading?: boolean;
  /** The first of the others are looked for, to stand below those there. */
  coming?: boolean;
  failed?: string;
}) {
  const [shown, setShown] = useState(PART);
  const all = groups.reduce((sum, group) => sum + group.rows.length, 0);
  // The end coming into sight shows more of a long list.
  const end = useRef<HTMLDivElement>(null);
  const more = shown < all;
  useEffect(() => {
    if (!more || !end.current) return undefined;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setShown((now) => now + PART);
    });
    observer.observe(end.current);
    return () => observer.disconnect();
  }, [more, shown]);
  // A row pressed with the mouse leaves the keyboard in the field.
  const keepFocus = (evt: MouseEvent) => evt.preventDefault();
  let left = shown;
  // A heading can come twice, and rows never go from one part to another.
  const met = new Map<string, number>();
  const keyOf = (heading = '') => {
    met.set(heading, (met.get(heading) ?? 0) + 1);
    return `${heading} ${met.get(heading)}`;
  };
  return (
    <div ref={list} className={css.Scroll}>
      {failed && (
        <Text size="T200" priority="300" role="status" className={css.Note}>
          {failed}
        </Text>
      )}
      {groups.map(({ heading, rows }) => {
        const part = rows.slice(0, Math.max(0, left));
        left -= rows.length;
        return (
          part.length > 0 && (
            <div key={keyOf(heading)} role="group" aria-label={heading}>
              {heading && (
                <Text as="h3" size="L400" className={css.Heading} aria-hidden>
                  {heading}
                </Text>
              )}
              {part.map((row) => (
                <button
                  key={row.key}
                  type="button"
                  role="checkbox"
                  aria-checked={row.picked}
                  className={row.short ? css.Short : css.Row}
                  onMouseDown={keepFocus}
                  onClick={row.onPick}
                  data-pick-row={row.key}
                >
                  {row.picture}
                  <span className={css.Words}>
                    <Text as="span" size="T400" truncate>
                      {row.title}
                    </Text>
                    {row.sub && (
                      <Text as="span" size="T200" priority="300" truncate>
                        {row.sub}
                      </Text>
                    )}
                  </span>
                  {row.says && (
                    <Text as="span" size="T200" priority="300" className={css.Says}>
                      {row.says}
                    </Text>
                  )}
                  <span className={css.Tick}>
                    {row.picked && <Icon size="100" src={Icons.Check} />}
                  </span>
                </button>
              ))}
            </div>
          )
        );
      })}
      {more && <div ref={end} style={{ height: 1 }} />}
      {((all === 0 && loading) || coming) && (
        <div role="status" aria-label="Loading">
          {[52, 38, 60, 44, 34].map((width) => (
            <div key={width} className={css.Ghost}>
              <span className={css.GhostPicture} />
              <span className={css.GhostWords} style={{ width: `${width}%` }} />
            </div>
          ))}
        </div>
      )}
      {all === 0 && !loading && nothing && (
        <Text size="T300" priority="400" role="status" className={css.Note}>
          {nothing}
        </Text>
      )}
    </div>
  );
}
