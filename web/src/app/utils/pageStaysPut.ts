/**
 * The app fills the window and scrolls inside it, never as a page. On an iPad
 * or iPhone the system draws over the window's lower part: the on-screen
 * keyboard, or the small bar an attached keyboard brings. WebKit leaves the
 * page's height as it is and scrolls the page until the caret shows, again at
 * every key typed. So the page keeps clear of what is covered itself, and is
 * put back in its place, where it then shows the caret without any scrolling.
 *
 * The on-screen keyboard takes its height from everything (`--keyboard-cover`,
 * part of `--safe-area-bottom`). The bar floats over the page, which keeps its
 * height: only the message field moves up, as far as the bar would lie on it
 * (`--bar-cover`). Once an iPhone is turned, WebKit and the system both say
 * that the bar is gone, while it stays where it was: until the field loses the
 * focus, the last that was known of it counts. Not so on an iPad, whose window
 * also changes its size without a turn and may then really stand clear of it.
 *
 * Above the keyboard of an iPhone on its side little is left, less than a
 * thread's two headers and its field are high. The root element is then marked
 * (`SHORT`), and a view leaves out what its field needs the room for: a field
 * that reaches under the keyboard is scrolled to, and the page put back, at
 * every key.
 */

const KEYBOARD = '--keyboard-cover';
const BAR = '--bar-cover';
const SHORT = 'data-short';

/** What covers less than this many px is the bar alone, not a keyboard. */
const KEYBOARD_MIN = 150;
/**
 * With less than this many px above the keyboard the window is short: two
 * headers (113), a message field (48) and the line of readers (28) with a
 * message above them do not fit.
 */
const SHORT_BELOW = 240;
/** How long after a turn WebKit may still say that the bar is gone. */
const TURN_MS = 1_500;
/** Between the bar and the message field, in px. */
const BAR_GAP = 4;

type Edges = { top: number; bottom: number };

/** What is typed into: the caret, or the field where the caret has no place. */
const typedInto = (doc: Document): Edges | undefined => {
  const field = doc.activeElement;
  if (!field || field === doc.body) return undefined;
  const selection = doc.getSelection();
  if ((field as HTMLElement).isContentEditable && selection?.rangeCount) {
    const caret = selection.getRangeAt(0).getClientRects()[0];
    if (caret?.height) return caret;
  }
  return field.getBoundingClientRect();
};

/** Whether a field that takes text has the focus, and with it a keyboard or its bar. */
const typing = (doc: Document): boolean => {
  const field = doc.activeElement as HTMLElement | null;
  return !!field && (field.isContentEditable || /^(INPUT|TEXTAREA)$/.test(field.tagName));
};

/**
 * Whether the page can stand in its place: with `shown` px of the window
 * uncovered, what is typed into ends above the rest. `scrolled` is how far the
 * page is scrolled now. What is taller than the space never fits, and does not
 * hold the page up.
 */
export const fitsInPlace = (typed: Edges | undefined, scrolled: number, shown: number): boolean =>
  !typed || typed.bottom - typed.top > shown || typed.bottom + scrolled <= shown + 1;

/**
 * From version 27.3 on WebKit can make the page shorter for the keyboard
 * itself (`interactive-widget`). It does so for the bar of an attached keyboard
 * too, across the whole width. Without it every version does the same.
 */
const leaveHeightToThePage = (doc: Document) => {
  const viewport = doc.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (viewport) viewport.content = viewport.content.replace(/,\s*interactive-widget=[\w-]+/, '');
};

export const keepPageInPlace = (win: typeof window = window): (() => void) => {
  const view = win.visualViewport;
  const root = win.document.documentElement;
  leaveHeightToThePage(win.document);

  let covered = 0;
  let { innerWidth: width } = win;
  let turnedAt = -Infinity;
  let bar = 0;
  let barKept = false;
  const { document: doc } = win;
  const phone = /iPhone|iPod/.test(win.navigator.userAgent);
  const back = () => {
    // Zoomed in, the page is scrolled by the user.
    if (view && view.scale > 1.01) return;
    if (win.scrollX === 0 && win.scrollY === 0 && !view?.offsetTop) return;
    const shown = root.clientHeight - covered;
    if (covered && !fitsInPlace(typedInto(win.document), win.scrollY, shown)) return;
    win.scrollTo(0, 0);
  };
  // WebKit does not tell that a field with the focus was taken off the page.
  let gone: MutationObserver | undefined;
  const fit = () => {
    if (view && view.scale <= 1.01) {
      const told = Math.max(0, Math.round(root.clientHeight - view.height));
      if (phone && bar && win.innerWidth !== width) turnedAt = Date.now();
      width = win.innerWidth;
      // While it turns, WebKit also says for a moment that half the page is covered.
      const turning = Date.now() - turnedAt < TURN_MS;
      barKept = !!bar && !told && typing(doc) && (barKept || turning);
      if (told && told < KEYBOARD_MIN) bar = told;
      else if (!barKept && !(told && turning)) bar = 0;
      if (!barKept) {
        gone?.disconnect();
        gone = undefined;
      } else if (!gone) {
        const watch = new win.MutationObserver(() => {
          if (!typing(doc)) fit();
        });
        watch.observe(doc.body, { childList: true, subtree: true });
        gone = watch;
      }
      const now = barKept ? bar : told;
      const more = now > covered;
      if (now !== covered) {
        covered = now;
        const keyboard = now >= KEYBOARD_MIN;
        root.style.setProperty(KEYBOARD, `${keyboard ? now : 0}px`);
        root.style.setProperty(BAR, `${now && !keyboard ? now + BAR_GAP : 0}px`);
      }
      root.toggleAttribute(SHORT, covered >= KEYBOARD_MIN && view.height < SHORT_BELOW);
      // In what scrolls by itself, as a dialog, WebKit shows a field only once
      // something is typed into it.
      const shown = root.clientHeight - covered;
      if (more && typing(doc) && !fitsInPlace(typedInto(doc), win.scrollY, shown)) {
        doc.activeElement?.scrollIntoView({ block: 'nearest' });
      }
    }
    back();
  };

  // Of a bar kept through a turn nothing tells that it went.
  const left = () => {
    if (barKept) setTimeout(fit);
  };

  fit();
  win.addEventListener('scroll', back, { passive: true });
  // What did not fit may fit now: a long message was sent, another field took
  // the focus.
  doc.addEventListener('selectionchange', back);
  doc.addEventListener('focusin', back);
  doc.addEventListener('focusout', left);
  view?.addEventListener('scroll', back);
  view?.addEventListener('resize', fit);
  win.addEventListener('resize', fit);
  return () => {
    win.removeEventListener('scroll', back);
    doc.removeEventListener('selectionchange', back);
    doc.removeEventListener('focusin', back);
    doc.removeEventListener('focusout', left);
    view?.removeEventListener('scroll', back);
    view?.removeEventListener('resize', fit);
    win.removeEventListener('resize', fit);
    gone?.disconnect();
    root.style.removeProperty(KEYBOARD);
    root.style.removeProperty(BAR);
    root.removeAttribute(SHORT);
  };
};
