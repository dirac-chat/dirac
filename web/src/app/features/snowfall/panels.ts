/** A part of the window, in its pixels. */
export type Box = { left: number; top: number; right: number; bottom: number };

/** A panel of the app with a color of its own, and what is seen of that color. */
export type Panel = {
  /** What the snow of the panel is put into: it lies over its color and under all it holds. */
  host: HTMLElement;
  box: Box;
};

/** Panels are at least this large. Smaller things stand on them. */
const LEAST = { width: 44, height: 22 };

const boxOf = (element: Element): Box => {
  const { left, top, right, bottom } = element.getBoundingClientRect();
  return { left, top, right, bottom };
};

const meet = (one: Box, other: Box): boolean =>
  one.right > other.left &&
  one.left < other.right &&
  one.bottom > other.top &&
  one.top < other.bottom;

const covers = (one: Box, other: Box): boolean =>
  one.left <= other.left + 1 &&
  one.top <= other.top + 1 &&
  one.right >= other.right - 1 &&
  one.bottom >= other.bottom - 1;

/**
 * The smallest box around what is left of `box` between the `others` over it.
 * Nothing if they cover it.
 */
export const leftOf = (box: Box, others: Box[]): Box | undefined => {
  const within = (low: number, high: number, edges: number[]) =>
    Array.from(new Set([low, high, ...edges.filter((edge) => edge > low && edge < high)])).sort(
      (one, other) => one - other
    );
  const across = within(
    box.left,
    box.right,
    others.flatMap(({ left, right }) => [left, right])
  );
  const down = within(
    box.top,
    box.bottom,
    others.flatMap(({ top, bottom }) => [top, bottom])
  );
  let left: Box | undefined;
  for (let column = 0; column < across.length - 1; column += 1) {
    for (let row = 0; row < down.length - 1; row += 1) {
      const x = (across[column] + across[column + 1]) / 2;
      const y = (down[row] + down[row + 1]) / 2;
      const taken = others.some(
        (other) => x > other.left && x < other.right && y > other.top && y < other.bottom
      );
      // A line of a pixel or two between panels is none.
      const slip = across[column + 1] - across[column] < 4 || down[row + 1] - down[row] < 4;
      if (!taken && !slip) {
        left = {
          left: Math.min(left?.left ?? Infinity, across[column]),
          top: Math.min(left?.top ?? Infinity, down[row]),
          right: Math.max(left?.right ?? -Infinity, across[column + 1]),
          bottom: Math.max(left?.bottom ?? -Infinity, down[row + 1]),
        };
      }
    }
  }
  return left;
};

/**
 * What is out of use, or only stands in for a moment for something else. A
 * sheet marks all that is behind it as well: that is still seen.
 */
const AWAY = '[inert], [aria-hidden="true"]:not([data-aria-hidden])';

/** Whether an element has more in it than snow; it is `:empty` without the snow if not. */
const holdsMore = (element: Element): boolean => {
  for (let node = element.firstChild; node; node = node.nextSibling) {
    if (node instanceof Element && !node.hasAttribute('data-snow')) return true;
    if (node instanceof Text && node.length > 0) return true;
  }
  return false;
};

/** Whether snow may be put into this part of the app: it is shown, and in use. */
export const takesSnow = (element: Element, root: Element): boolean => {
  const away = element.closest(AWAY);
  // All of the app is behind an open dialog, and still seen.
  const inUse = !away || away.contains(root);
  return inUse && element.getClientRects().length > 0;
};

/**
 * Takes the snow out of an element that has nothing else in it any more. The
 * app puts some of its layers away by emptying them: with snow in it such a
 * layer would stay, over all that is behind it.
 */
export const leaveIfAlone = (element: Element) => {
  if (!element.firstElementChild?.hasAttribute('data-snow') || holdsMore(element)) return;
  element.querySelectorAll(':scope > [data-snow]').forEach((snow) => snow.remove());
};

/** Whether nothing shows through this color. */
export const isSolid = (color: string) => /^rgb\(|^#|^color\((?!.*\/)/.test(color);

/**
 * The panels the window shows, from the back to the front: every large part
 * of the app with a color that hides what is behind it. And what scrolls in
 * them, which is not looked into, nor what is away.
 */
export const findPanels = (
  root: Element,
  view: Box
): { panels: Panel[]; scrolling: HTMLElement[] } => {
  const found: { element: HTMLElement; box: Box }[] = [];
  const scrolling: HTMLElement[] = [];
  const visit = (parent: Element) => {
    Array.from(parent.children).forEach((element) => {
      if (!(element instanceof HTMLElement)) return;
      if (element.matches(AWAY) || element.hasAttribute('data-snow')) return;
      const box = boxOf(element);
      const style = getComputedStyle(element);
      if (style.display === 'contents') {
        visit(element);
        return;
      }
      if (box.right - box.left < LEAST.width || box.bottom - box.top < LEAST.height) return;
      if (!meet(box, view) || style.visibility === 'hidden') return;
      const scrolls = /auto|scroll/.test(style.overflowY);
      const solid = isSolid(style.backgroundColor) && parseFloat(style.borderTopLeftRadius) === 0;
      if (solid && !scrolls) found.push({ element, box });
      if (scrolls) scrolling.push(element);
      else visit(element);
    });
  };
  visit(root);
  const panels = found.flatMap(({ element, box }, index) => {
    const over = found.filter(
      (other, place) => place > index && (element.contains(other.element) || covers(other.box, box))
    );
    const inWindow = {
      left: Math.max(box.left, view.left),
      top: Math.max(box.top, view.top),
      right: Math.min(box.right, view.right),
      bottom: Math.min(box.bottom, view.bottom),
    };
    const seen = leftOf(
      inWindow,
      over.map((other) => other.box)
    );
    if (!seen) return [];
    // A header that stands over the page with its shadow keeps to do so: it
    // is in front with all it holds, so the snow goes into it.
    let host = element;
    for (;;) {
      const only: Element | undefined = Array.from(host.children).find(
        (child) => !child.hasAttribute('data-snow')
      );
      if (
        !(only instanceof HTMLElement) ||
        host.childElementCount > 1 + host.querySelectorAll(':scope > [data-snow]').length ||
        !covers(boxOf(only), box) ||
        getComputedStyle(only).position === 'static' ||
        getComputedStyle(only).zIndex === 'auto'
      ) {
        break;
      }
      host = only;
    }
    return [{ host, box: seen }];
  });
  return { panels, scrolling };
};

/**
 * The rows and buttons that stand on a panel in the panel's own color: they
 * look the same see-through, and the snow is seen behind them.
 */
export const findClear = (root: Element, view: Box): HTMLElement[] => {
  const colors = new Map<Element, string>();
  /** The color an element stands on; none if it floats over what else is there. */
  const under = (element: Element): string => {
    const parent = element.parentElement;
    const { position, zIndex } = getComputedStyle(element);
    if (!parent || (position !== 'static' && zIndex !== 'auto')) return '';
    const known = colors.get(parent);
    if (known !== undefined) return known;
    const own = getComputedStyle(parent).backgroundColor;
    let color = own;
    if (!isSolid(own)) color = /, 0\)$|^transparent$/.test(own) ? under(parent) : '';
    colors.set(parent, color);
    return color;
  };
  return Array.from(root.querySelectorAll<HTMLElement>('button, [aria-selected]')).filter(
    (element) => {
      if (element.hasAttribute('data-snow-clear')) return false;
      if (!meet(boxOf(element), view)) return false;
      const color = getComputedStyle(element).backgroundColor;
      return isSolid(color) && color === under(element);
    }
  );
};
