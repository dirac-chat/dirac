import React, {
  FocusEvent,
  KeyboardEvent,
  ReactNode,
  RefObject,
  useLayoutEffect,
  useRef,
} from 'react';
import classNames from 'classnames';
import { useLocation } from 'react-router-dom';
import { Icon, IconButton, Icons, Scroll, Text } from 'folds';
import { overlayOpen } from '../../../utils/dom';
import { escapeTaken, takeEscape } from '../../../utils/escapeTaken';
import { RunsOn } from '../../../styles/RunsOn.css';
import { SEARCH_COLUMN_WIDTH } from '../side-search/sideSearch';
import { takeOpened } from './useBeside';
import { useSteadyScroll } from './useSteadyScroll';
import * as css from './beside.css';

const ROW_ID = 'data-beside-row';
const ROW = `[${ROW_ID}]`;
const OPENS = '[data-open]';
/** What of a row takes the keyboard: the button that opens it, once it has one. */
const keyPlace = (row: HTMLElement): HTMLElement => row.querySelector<HTMLElement>(OPENS) ?? row;

export type BesideFrameProps = {
  title: string;
  /** Over the room instead of beside it. */
  page: boolean;
  /** Left for one of its messages: it stays as it is, out of sight. */
  away: boolean;
  onClose: () => void;
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Told beside the title. */
  news?: ReactNode;
  children: ReactNode;
};

/**
 * A list of the room's messages beside it, in the place of a search's results
 * and with their width, or as a page over the room. Escape closes it, the
 * arrows go from message to message, Enter opens one.
 */
export function BesideFrame({
  title,
  page,
  away,
  onClose,
  scrollRef,
  news,
  children,
}: BesideFrameProps) {
  const ref = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  useSteadyScroll(scrollRef, contentRef);

  // Before it is painted: a key pressed as soon as it is seen is the list's.
  // Closed and opened again at once it was never away, but has a new address.
  const { key: locationKey } = useLocation();
  useLayoutEffect(() => {
    if (takeOpened()) ref.current?.focus({ preventScroll: true });
  }, [locationKey]);
  // Back at the list, the keys go on from the message that was opened.
  const wasAway = useRef(away);
  useLayoutEffect(() => {
    const back = wasAway.current && !away;
    wasAway.current = away;
    if (!back || !ref.current) return;
    takeOpened();
    const opened = ref.current.querySelector<HTMLElement>(`${ROW}[aria-current] ${OPENS}`);
    (opened ?? ref.current).focus({ preventScroll: true });
  }, [away]);

  // The room under a page is neither read out nor reached by the keys. Its
  // parts stand beside the page and beside the row the page is in.
  const covers = page && !away;
  useLayoutEffect(() => {
    const own = ref.current;
    const row = own?.parentElement;
    if (!covers || !row) return undefined;
    const under = [...(row.parentElement?.children ?? []), ...row.children].filter(
      (one): one is HTMLElement =>
        one instanceof HTMLElement && one !== own && one !== row && !one.inert
    );
    const setInert = (inert: boolean) => {
      under.forEach((one) => one.toggleAttribute('inert', inert));
    };
    setInert(true);
    return () => setInert(false);
  });

  // A button that goes with the keyboard on it hands it on: to its row, where
  // that only got other content, or else (one unpinned) to the row in its
  // place, or to the list. A row not read yet has the keyboard itself, until
  // its button is there. No blur comes from an element that is taken out.
  const held = useRef<{ element: Element; id: string | null; at: number }>(undefined);
  useLayoutEffect(() => {
    const own = ref.current;
    if (!own) return undefined;
    // Runs before the change is painted.
    const observer = new MutationObserver(() => {
      if (!held.current) return;
      const { element, id, at } = held.current;
      if (element.isConnected && !element.matches(ROW)) return;
      const { activeElement } = document;
      if (activeElement !== document.body && activeElement !== element) return;
      const rows = Array.from(own.querySelectorAll<HTMLElement>(ROW));
      const row =
        rows.find((one) => one.getAttribute(ROW_ID) === id) ??
        (at < 0 ? undefined : rows[Math.min(at, rows.length - 1)]);
      const next = row ? keyPlace(row) : own;
      if (next !== element) next.focus({ preventScroll: true });
    });
    observer.observe(own, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);
  const handleFocus = ({ target }: FocusEvent) => {
    const rows = Array.from(ref.current?.querySelectorAll(ROW) ?? []);
    const at = rows.findIndex((row) => row.contains(target));
    held.current = { element: target, id: rows[at]?.getAttribute(ROW_ID) ?? null, at };
  };
  const handleBlur = () => {
    held.current = undefined;
  };

  // What is open over the list (a picture, a menu) takes the Escape. It is
  // looked for before any handler closes it.
  const covered = useRef(false);
  const handleKeyDownFirst = (evt: KeyboardEvent) => {
    if (evt.key === 'Escape') covered.current = overlayOpen();
  };
  const handleKeyDown = (evt: KeyboardEvent) => {
    const { target, nativeEvent } = evt;
    if (!(target instanceof Element) || !ref.current?.contains(target)) return;
    if (evt.key === 'Escape') {
      if (covered.current || escapeTaken(nativeEvent)) return;
      takeEscape(nativeEvent);
      onClose();
      return;
    }
    if (evt.key !== 'ArrowDown' && evt.key !== 'ArrowUp') return;
    // A player's own controls use the arrows.
    if (target.closest('input:not([type="checkbox"]), video, audio, [role="slider"]')) return;
    const rows = Array.from(ref.current.querySelectorAll<HTMLElement>(ROW));
    const at = rows.findIndex((row) => row.contains(document.activeElement));
    const step = evt.key === 'ArrowDown' ? 1 : -1;
    const next = rows[at < 0 ? 0 : at + step];
    if (!next) return;
    evt.preventDefault();
    keyPlace(next).focus({ preventScroll: true });
    next.scrollIntoView({ block: 'nearest' });
  };

  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <aside
      ref={ref}
      aria-label={title}
      // The keyboard starts here, on no message yet.
      tabIndex={-1}
      className={classNames(page ? css.Page : css.Column, away && css.Away)}
      style={page ? undefined : { width: SEARCH_COLUMN_WIDTH }}
      data-testid="beside"
      data-beside
      inert={away}
      onKeyDownCapture={handleKeyDownFirst}
      onKeyDown={handleKeyDown}
      onFocus={handleFocus}
      onBlur={handleBlur}
    >
      <header className={css.Head}>
        {page && (
          <IconButton fill="None" aria-label="Back" onClick={onClose}>
            <Icon src={Icons.ArrowLeft} />
          </IconButton>
        )}
        <Text as="h2" size={page ? 'H4' : 'H5'} truncate>
          {title}
        </Text>
        <span className={css.HeadEnd}>
          {news}
          {!page && (
            <IconButton size="300" radii="300" fill="None" aria-label="Close" onClick={onClose}>
              <Icon size="400" src={Icons.Cross} />
            </IconButton>
          )}
        </span>
      </header>
      <div className={css.Body}>
        <Scroll
          ref={scrollRef}
          className={classNames(css.Scroller, RunsOn)}
          size="300"
          hideTrack
          visibility="Hover"
          data-testid="beside-list"
        >
          <div ref={contentRef} className={css.Inside}>
            {children}
          </div>
        </Scroll>
      </div>
    </aside>
  );
}
