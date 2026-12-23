import React, { ReactNode, RefObject, useLayoutEffect, useRef } from 'react';
import {
  Button,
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
import { useAccount, useStreamItems } from '../../../../backend/hooks';
import { Page, PageHeader } from '../../../components/page';
import { ScrollTopContainer } from '../../../components/scroll-top-container';
import * as page from '../../../features/explore-rooms/explore.css';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { loggedInAccounts } from '../../../state/backend';
import { useSetMobileNavOpen } from '../../../state/mobileNav';
import { AccountPicture, nameOf } from '../sidebar/AccountRail';
import * as css from './inbox.css';

/** A button with words, of the one size they all have. */
export function Act({
  children,
  icon,
  primary,
  busy,
  off,
  label,
  onClick,
}: {
  children: ReactNode;
  icon?: IconSrc;
  primary?: boolean;
  /** It is doing it. */
  busy?: boolean;
  /** There is nothing for it to do now. */
  off?: boolean;
  /** Its name for a screen reader, where its words alone do not say what it acts on. */
  label?: string;
  onClick: () => void;
}) {
  const variant = primary ? 'Primary' : 'Secondary';
  const fill = primary ? 'Solid' : 'Soft';
  const before = icon && <Icon src={icon} size="100" />;
  return (
    <Button
      className={css.Act}
      type="button"
      size="300"
      radii="400"
      variant={variant}
      fill={fill}
      before={busy ? <Spinner size="100" variant={variant} fill={fill} /> : before}
      aria-label={label}
      aria-busy={busy || undefined}
      aria-disabled={busy || undefined}
      disabled={off && !busy}
      onClick={busy ? undefined : onClick}
    >
      <Text as="span" size="B300">
        {children}
      </Text>
    </Button>
  );
}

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

/** Whose page it is, where there could be a doubt. */
function PageAccount({ phone }: { phone: boolean }) {
  const account = useAccount();
  const accounts = loggedInAccounts(useStreamItems('accounts', {}, undefined));
  const own = accounts.find((one) => one.account === account);
  if (!own || accounts.length < 2) return null;
  const name = nameOf(own);
  return (
    <div className={page.Account} data-named={!phone} title={account} data-testid="page-account">
      <span className={page.AccountFace}>
        <AccountPicture summary={own} />
      </span>
      {phone ? (
        <span className={page.Spoken}>{name}</span>
      ) : (
        <Text as="span" size="T300" truncate>
          {name}
        </Text>
      )}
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
  const keepPlace = useKeptPlace(scrollRef, contentRef);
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
          <Text as="h1" size={phone ? 'H4' : 'H3'} truncate className={page.Title}>
            {title}
          </Text>
          <div className={css.HeaderEnd}>
            <PageAccount phone={phone} />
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
