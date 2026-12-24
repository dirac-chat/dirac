import React, { ReactNode, RefObject, useEffect, useLayoutEffect, useRef } from 'react';
import {
  Icon,
  IconButton,
  IconSrc,
  Icons,
  Scroll,
  Spinner,
  Text,
  Tooltip,
  TooltipProvider,
  toRem,
} from 'folds';
import { useLocation, useNavigationType } from 'react-router-dom';
import { Act } from '../../../components/act';
import { Page, PageHeader } from '../../../components/page';
import { ScrollTopContainer } from '../../../components/scroll-top-container';
import { WhosePage } from '../../../components/whose-page';
import * as page from '../../../features/explore-rooms/explore.css';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { useSetMobileNavOpen } from '../../../state/mobileNav';
import { focusLost } from '../../../utils/dom';
import * as css from './inbox.css';

/** One line about the list, above it or at its end. */
export function Notice({
  children,
  problem,
  onRetry,
}: {
  children: ReactNode;
  /** Something failed. */
  problem?: boolean;
  onRetry?: () => void;
}) {
  return (
    <div className={css.Notice} data-problem={problem}>
      <Icon src={problem ? Icons.Warning : Icons.Info} size="100" />
      <Text as="span" size="T300" className={css.NoticeWords} role={problem ? 'alert' : undefined}>
        {children}
      </Text>
      {onRetry && <Act onClick={onRetry}>Try again</Act>}
    </div>
  );
}

/** That there is nothing, in its own words. */
export function Nothing({ children }: { children: string }) {
  return (
    <div className={css.Nothing}>
      <Text as="p" size="T400" style={{ fontWeight: 500 }}>
        {children}
      </Text>
    </div>
  );
}

const WAITING = [
  [28, 50],
  [45, 73],
  [42, 66],
  [39, 59],
];

/** Gray rows where a list will stand. */
export function WaitingRows({
  count = WAITING.length,
  label,
  testId,
}: {
  count?: number;
  label: string;
  testId?: string;
}) {
  return (
    <div role="status" aria-label={label} data-waiting data-testid={testId}>
      {Array.from({ length: count }, (_, index) => {
        const [name, words] = WAITING[index % WAITING.length];
        return (
          <div
            key={index}
            className={css.Row}
            style={{ opacity: Math.max(0.4, 1 - index * 0.16) }}
            aria-hidden
          >
            <span className={css.WaitingFace} style={{ width: toRem(44), height: toRem(44) }} />
            <span className={page.WaitingLines}>
              <span className={css.WaitingLine} style={{ height: toRem(12), width: `${name}%` }} />
              <span className={css.WaitingLine} style={{ height: toRem(9), width: `${words}%` }} />
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** An icon at the end of the page's top line, with its name on hovering. */
export function HeaderButton({
  icon,
  label,
  busy,
  onClick,
}: {
  icon: IconSrc;
  label: string;
  busy?: boolean;
  onClick: () => void;
}) {
  return (
    <TooltipProvider
      position="Bottom"
      align="End"
      offset={4}
      tooltip={
        <Tooltip>
          <Text>{label}</Text>
        </Tooltip>
      }
    >
      {(ref) => (
        <IconButton
          ref={ref}
          className={css.HeaderButton}
          fill="None"
          aria-label={label}
          aria-busy={busy || undefined}
          onClick={busy ? undefined : onClick}
        >
          {busy ? <Spinner size="200" variant="Secondary" /> : <Icon src={icon} />}
        </IconButton>
      )}
    </TooltipProvider>
  );
}

/** How far each page of the history was scrolled, to come back to. */
const scrolled = new Map<string, number>();
/** How long what a page shows may take to be as high as it was. */
const COME_BACK_MS = 1500;

/** Back comes to the place in the list where the page was left. */
const useKeptPlace = (
  scrollRef: RefObject<HTMLDivElement | null>,
  contentRef: RefObject<HTMLDivElement | null>
) => {
  const { key } = useLocation();
  const cameBack = useNavigationType() === 'POP';
  const first = useRef(true);
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    // Another filter is a page of its own in the history, on the same list.
    const arrived = first.current;
    first.current = false;
    const place = cameBack ? scrolled.get(key) : undefined;
    if (!scroller || !content) return undefined;
    if (!place) {
      if (!arrived) scroller.scrollTop = 0;
      return undefined;
    }
    const until = Date.now() + COME_BACK_MS;
    const go = () => {
      scroller.scrollTop = place;
      return Math.abs(scroller.scrollTop - place) < 2 || Date.now() > until;
    };
    if (go()) return undefined;
    const observer = new ResizeObserver(() => go() && observer.disconnect());
    observer.observe(content);
    // Whoever scrolls meanwhile goes where they like.
    const stop = () => observer.disconnect();
    const own = ['wheel', 'touchstart', 'keydown'] as const;
    own.forEach((type) => scroller.addEventListener(type, stop, { passive: true }));
    return () => {
      stop();
      own.forEach((type) => scroller.removeEventListener(type, stop));
    };
  }, [key, cameBack, scrollRef, contentRef]);
  return (top: number) => scrolled.set(key, top);
};

/** What stands in the list as one, by which the keyboard goes on. */
const ITEM = '[data-item]';

/**
 * When what had the focus went from the page, or is off, the one now in the
 * place of its row gets it, else the page's name. The row, not a button in it:
 * the next Enter must not answer what nobody has looked at.
 */
const useKeptFocus = (
  contentRef: RefObject<HTMLDivElement | null>,
  headingRef: RefObject<HTMLHeadingElement | null>
) => {
  const last = useRef<{ element: HTMLElement; item?: Element; at: number }>(undefined);
  useEffect(() => {
    const content = contentRef.current;
    const keep = ({ target }: FocusEvent) => {
      if (!(target instanceof HTMLElement)) return;
      const item = target.closest(ITEM) ?? undefined;
      const items = Array.from(content?.querySelectorAll(ITEM) ?? []);
      last.current = { element: target, item, at: item ? items.indexOf(item) : -1 };
    };
    content?.addEventListener('focusin', keep);
    return () => content?.removeEventListener('focusin', keep);
  }, [contentRef]);
  useLayoutEffect(() => {
    if (!last.current) return;
    const { element, item, at } = last.current;
    if (element.isConnected && !element.matches(':disabled')) return;
    // A button that is off loses the focus only with the next picture.
    if (!focusLost() && document.activeElement !== element) return;
    last.current = undefined;
    const items = Array.from(contentRef.current?.querySelectorAll<HTMLElement>(ITEM) ?? []);
    const next =
      item && (items.find((one) => one === item) ?? items[Math.min(at, items.length - 1)]);
    const target = next ?? headingRef.current;
    if (!target) return;
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
  });
};

/** A page beside the Home list: its name in the top line, and one column under it. */
export function InboxPage({
  title,
  icon,
  action,
  scrollRef,
  children,
  testId,
}: {
  title: string;
  icon: IconSrc;
  action?: ReactNode;
  scrollRef: RefObject<HTMLDivElement | null>;
  children: ReactNode;
  testId: string;
}) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const setMobileNavOpen = useSetMobileNavOpen();
  const contentRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const keepPlace = useKeptPlace(scrollRef, contentRef);
  useKeptFocus(contentRef, headingRef);
  return (
    <Page>
      <div className={page.Frame}>
        <PageHeader className={page.Head} data-phone={phone}>
          {phone ? (
            <IconButton onClick={() => setMobileNavOpen(true)} aria-label="Back">
              <Icon src={Icons.ArrowLeft} />
            </IconButton>
          ) : (
            <Icon src={icon} size="200" />
          )}
          <Text as="h1" ref={headingRef} size={phone ? 'H4' : 'H3'} truncate className={page.Title}>
            {title}
          </Text>
          <div className={css.HeaderEnd}>
            <WhosePage phone={phone} />
            {action}
          </div>
        </PageHeader>
        <div className={page.Body}>
          <ScrollTopContainer scrollRef={scrollRef} anchorRef={topRef}>
            <IconButton
              onClick={() => scrollRef.current?.scrollTo({ top: 0 })}
              variant="SurfaceVariant"
              radii="Pill"
              outlined
              size="300"
              aria-label="Scroll to Top"
            >
              <Icon src={Icons.ChevronTop} size="300" />
            </IconButton>
          </ScrollTopContainer>
          <Scroll
            ref={scrollRef}
            hideTrack
            visibility="Hover"
            onScroll={(evt) => keepPlace(evt.currentTarget.scrollTop)}
          >
            <div ref={contentRef} className={css.Column} data-testid={testId}>
              <div className={css.Top}>
                <div ref={topRef} className={css.TopReach} />
              </div>
              {children}
            </div>
          </Scroll>
        </div>
      </div>
    </Page>
  );
}
