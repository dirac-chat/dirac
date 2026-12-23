// Right clicks that say what happened when no menu comes.

/**
 * Writes down, in the page, what the next click on the row meets: what the
 * pointer's events went to and what lay under it, where the view stood, and
 * what was drawn from now until shortly after the click.
 *
 * @param {Element} row
 */
const record = (row) => {
  window.clickRecord?.stop();
  const MOST = 200;
  const from = performance.now();
  let until = Infinity;
  /** @type {string[]} */
  const lines = [];
  /** @param {string} text */
  const say = (text) => {
    const now = performance.now();
    if (now > until) return;
    lines.push(`${Math.round(now - from)} ms ${text}`);
    if (lines.length > MOST) lines.shift();
  };
  /** @param {EventTarget | null | undefined} node */
  const name = (node) => {
    if (!(node instanceof Element)) return node instanceof Node ? node.nodeName : 'nothing';
    const { id, dataset } = /** @type {HTMLElement} */ (node);
    const data = Object.entries(dataset).map(([key, value]) => `[${key}=${value}]`);
    return `${node.localName}${id && `#${id}`}${data.join('')}`;
  };
  /** @param {EventTarget | null | undefined} node */
  const path = (node) => {
    const names = [];
    for (let at = node instanceof Element ? node : null; at; at = at.parentElement) {
      names.push(name(at));
    }
    return names.slice(0, 8).join(' < ') || name(node);
  };
  const view = () => {
    const timeline = document.querySelector('[data-testid="timeline"]');
    const copy = document.querySelector('[data-testid="timeline-handoff"]');
    const { top, bottom } = row.getBoundingClientRect();
    return [
      `row ${row.isConnected ? `${Math.round(top)} to ${Math.round(bottom)}` : 'gone'}`,
      timeline
        ? `view ${Math.round(timeline.scrollTop)} of ${timeline.scrollHeight - timeline.clientHeight}`
        : 'no timeline',
      `loading ${!!timeline?.hasAttribute('data-timeline-loading')}`,
      `placeholders ${!!timeline?.querySelector('[data-older-placeholders]')}`,
      `intro ${!!timeline?.querySelector('[data-room-intro]')}`,
      `old view on top ${!!copy?.firstChild}`,
      `selected "${String(window.getSelection()).slice(0, 40)}"`,
    ].join(', ');
  };

  /** @param {Event} event */
  const onPointer = (event) => {
    const { clientX, clientY } = /** @type {MouseEvent} */ (event);
    const under = document.elementFromPoint(clientX, clientY);
    say(`${event.type} at ${Math.round(clientX)},${Math.round(clientY)} on ${path(event.target)}`);
    if (under !== event.target) say(`  under it now ${path(under)}`);
    say(`  ${view()}`);
    if (event.type === 'mouseup') until = performance.now() + 500;
  };
  const pointer = ['mousedown', 'contextmenu', 'mouseup'];
  pointer.forEach((type) => window.addEventListener(type, onPointer, true));
  const onScroll = () => say(`scrolled: ${view()}`);
  window.addEventListener('scroll', onScroll, true);
  const drawn = new MutationObserver((changes) => {
    if (performance.now() > until) return;
    changes.slice(0, 20).forEach(({ target, addedNodes, removedNodes }) => {
      const came = Array.from(addedNodes).slice(0, 3).map(name);
      const went = Array.from(removedNodes).slice(0, 3).map(name);
      say(`drawn in ${name(target)}: came ${came.join(' ')}; went ${went.join(' ')}`);
    });
    if (changes.length > 20) say(`  and ${changes.length - 20} more`);
    say(`  ${view()}`);
  });
  drawn.observe(document.body, { childList: true, subtree: true });

  window.clickRecord = {
    lines,
    stop: () => {
      pointer.forEach((type) => window.removeEventListener(type, onPointer, true));
      window.removeEventListener('scroll', onScroll, true);
      drawn.disconnect();
      window.clickRecord = undefined;
    },
  };
};

/**
 * Right-clicks the row, and answers whether the first click brought `item`,
 * an entry of its menu. If not, what is known of that click is printed, and
 * the row is clicked again so that the suite can go on: whoever asks counts
 * the miss as a fault of its own.
 *
 * @param {import('playwright-core').Locator} row
 * @param {import('playwright-core').Locator} item
 * @param {{ timeout: number }} patience
 */
export const rightClick = async (row, item, patience) => {
  const page = row.page();
  await row.waitFor(patience);
  await row.evaluate(record, undefined, patience);
  await row.click({ button: 'right', ...patience });
  const came = await item.waitFor({ timeout: 5000 }).then(
    () => true,
    () => false
  );
  const lines = await page.evaluate(() => {
    const kept = window.clickRecord?.lines ?? ['the page was loaded again'];
    window.clickRecord?.stop();
    return kept;
  });
  if (came) return true;
  console.log(['NO MENU after a right click', ...lines].join('\n  '));
  await row.click({ button: 'right', ...patience });
  await item.waitFor(patience);
  return false;
};
