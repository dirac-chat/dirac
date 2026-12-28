// Whether all of a call's screen is where it can be seen and pressed.

/** @typedef {{ x: number, y: number, width: number, height: number }} Box */
/** @typedef {{ name: string, box: Box, free: boolean }} Button `free`: a press in its middle reaches it */

/** In the page: the boxes of the call's screen, and what the system keeps of each edge. */
export const CALL_LAYOUT = `
  const box = (one) => {
    const { x, y, width, height } = one.getBoundingClientRect();
    return { x, y, width, height };
  };
  const edges = document.body.appendChild(document.createElement('div'));
  edges.style.cssText = 'position:fixed;visibility:hidden;' + ['top', 'right', 'bottom', 'left']
    .map((edge) => 'padding-' + edge + ':env(safe-area-inset-' + edge + ',0px)').join(';');
  const { paddingTop, paddingRight, paddingBottom, paddingLeft } = getComputedStyle(edges);
  const [top, right, bottom, left] =
    [paddingTop, paddingRight, paddingBottom, paddingLeft].map(parseFloat);
  edges.remove();
  const end = document.querySelector('button[aria-label="End"]');
  const stage = document.querySelector('[data-testid="call-stage"]');
  if (!end || !stage) return null;
  const menu = document.querySelector('[aria-label="Raise My Hand"]')?.closest('[tabindex="-1"]');
  return {
    window: { width: window.innerWidth, height: window.innerHeight },
    kept: { top, right, bottom, left },
    wide: document.documentElement.scrollWidth,
    stage: box(stage),
    tiles: [...stage.querySelectorAll('[data-call-tile]')].map(box),
    menu: menu ? box(menu) : null,
    buttons: [...end.parentElement.querySelectorAll('button')].map((button) => {
      const { x, y, width, height } = box(button);
      const there = document.elementFromPoint(x + width / 2, y + height / 2);
      return {
        name: button.getAttribute('aria-label') ?? '',
        box: { x, y, width, height },
        free: !!there && (button.contains(there) || there.contains(button) && there !== document.body),
      };
    }),
  };`;

/** Smaller than this in either direction a button is hard to press with a finger. */
const LEAST = 36;

/**
 * What is wrong with it, in words; nothing where all is well.
 *
 * @param {{ window: { width: number, height: number }, wide: number, stage: Box, tiles: Box[],
 *   kept: { top: number, right: number, bottom: number, left: number }, menu: Box | null,
 *   buttons: Button[] } | null} seen
 */
export const layoutFaults = (seen) => {
  if (!seen) return ['there is no call on the screen'];
  const { window, kept, wide, stage, tiles, buttons, menu } = seen;
  // Half a pixel is rounding.
  const within = (one, { x, y, width, height }) =>
    one.x >= x - 0.5 &&
    one.y >= y - 0.5 &&
    one.x + one.width <= x + width + 0.5 &&
    one.y + one.height <= y + height + 0.5;
  const over = (one, other) =>
    one.x + 0.5 < other.x + other.width &&
    other.x + 0.5 < one.x + one.width &&
    one.y + 0.5 < other.y + other.height &&
    other.y + 0.5 < one.y + one.height;
  const free = {
    x: kept.left,
    y: kept.top,
    width: window.width - kept.left - kept.right,
    height: window.height - kept.top - kept.bottom,
  };
  return [
    ...(wide > window.width ? ['the page goes on sideways'] : []),
    ...(buttons.length < 5 ? [`only ${buttons.length} buttons`] : []),
    ...(tiles.length === 0 ? ['nobody is shown'] : []),
    ...(within(stage, free) ? [] : ['the people lie under an edge of the system']),
    ...(menu && !within(menu, free) ? ['the menu goes over an edge'] : []),
    ...buttons.flatMap(({ name, box, free: reached }, index) => [
      ...(within(box, free) ? [] : [`${name}: under an edge of the system`]),
      ...(Math.min(box.width, box.height) < LEAST ? [`${name}: too small`] : []),
      // A menu that is open lies over some of them.
      ...(reached || menu ? [] : [`${name}: covered`]),
      ...(over(box, stage) ? [`${name}: over the people`] : []),
      ...buttons
        .slice(index + 1)
        .filter((other) => over(box, other.box))
        .map((other) => `${name}: over ${other.name}`),
    ]),
  ];
};
