// What `icon-button-names` looks for on a page beyond a missing name: names
// that tell nothing, choices that are only drawn, what only a mouse can press,
// where the Tab key goes, and what a screen reader is given to say.

/** What a person presses or types in. */
const CONTROL = [
  'button',
  'a[href]',
  'input',
  'select',
  'textarea',
  'summary',
  'video[controls]',
  'audio[controls]',
  '[contenteditable="true"]',
  ...['button', 'link', 'switch', 'checkbox', 'radio', 'tab', 'option', 'slider', 'menuitem'].map(
    (role) => `[role="${role}"]`
  ),
].join(', ');

/** Runs in the page before anything of it: what the checks below share. */
export const installControls = (control) => {
  const shown = (element) => {
    const { width, height } = element.getBoundingClientRect();
    return (
      width > 1 &&
      height > 1 &&
      getComputedStyle(element).visibility !== 'hidden' &&
      !element.closest('[aria-hidden="true"], [inert]')
    );
  };
  const nameOf = (element) => {
    const by = element.getAttribute('aria-labelledby');
    const text = by
      ? by
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent ?? '')
          .join(' ')
      : element.getAttribute('aria-label') ??
        (element.innerText || element.getAttribute('alt') || element.getAttribute('title') || '');
    return text.replace(/\s+/g, ' ').trim();
  };
  window.controlsOf = {
    all: () => Array.from(document.querySelectorAll(control)).filter(shown),
    nameOf,
    shown,
    html: (element) => element.outerHTML.slice(0, 300),
  };
};

/** Makes the checks ready in every page of a context. */
export const readyControls = (context) => context.addInitScript(installControls, CONTROL);

/** Controls whose name is that of an icon's drawing or file. */
export const namedAsIcons = (page, icons) =>
  page.evaluate((names) => {
    const { all, nameOf, html } = window.controlsOf;
    return all()
      .filter((element) => element.querySelector('svg, img'))
      .filter((element) => {
        const name = nameOf(element);
        return names.includes(name) || /^[\w-]+\.svg$/i.test(name);
      })
      .map(html);
  }, icons);

/**
 * Controls of one name beside each other: the smallest part of the page around
 * both holds only a few, and no group names tell them apart.
 */
export const sameNames = (page) =>
  page.evaluate(() => {
    const FEW = 10;
    const { all, nameOf } = window.controlsOf;
    const controls = all();
    const groups = (element) => {
      const names = [];
      for (let at = element.parentElement; at; at = at.parentElement) {
        if (/^(group|radiogroup|tablist|dialog)$/.test(at.getAttribute('role') ?? '')) {
          names.push(at.getAttribute('aria-label') ?? '');
        }
        // Two messages of one person are not beside each other.
        const { itemId, besideRow } = at.dataset;
        if (itemId ?? besideRow) names.push(itemId ?? besideRow);
      }
      return names.join(' < ');
    };
    const known = new Map();
    const found = [];
    controls.forEach((element) => {
      const name = nameOf(element);
      const role = element.getAttribute('role') ?? element.tagName;
      const key = JSON.stringify([role, name, groups(element)]);
      const before = known.get(key);
      known.set(key, element);
      if (!before || !name) return;
      // Links to one place may well have one name.
      if (element.matches('a') && element.getAttribute('href') === before.getAttribute('href')) {
        return;
      }
      let around = before;
      while (!around.contains(element)) around = around.parentElement;
      if (controls.filter((one) => around.contains(one)).length <= FEW) found.push(name);
    });
    return found;
  });

/**
 * `aria-selected` says something of a tab, an option or a cell only: on
 * anything else the choice is drawn and not said, unless that or what is in it
 * says so with `aria-current`.
 */
export const unsaidChoices = (page) =>
  page.evaluate(() =>
    Array.from(document.querySelectorAll('[aria-selected="true"]'))
      .filter(
        (element) =>
          window.controlsOf.shown(element) &&
          !/^(tab|option|gridcell|row|treeitem|columnheader|rowheader)$/.test(
            element.getAttribute('role') ?? ''
          ) &&
          ![element, ...element.querySelectorAll('*')].some((one) =>
            one.matches('[aria-current]:not([aria-current="false"])')
          )
      )
      .map(window.controlsOf.html)
  );

/**
 * What does something when clicked, says so with its pointer, and is no
 * control: neither the Tab key nor a screen reader gets to it. React keeps
 * what an element listens to on the element. One that holds the control for
 * the same thing, or stands in one, is only its larger target.
 */
export const mouseOnly = (page) =>
  page.evaluate((control) => {
    const listening = (element) => {
      const key = Object.keys(element).find((one) => one.startsWith('__reactProps$'));
      return !!key && !!element[key].onClick;
    };
    return Array.from(document.querySelectorAll('body *'))
      .filter(
        (element) =>
          listening(element) &&
          window.controlsOf.shown(element) &&
          getComputedStyle(element).cursor === 'pointer' &&
          !element.closest(control) &&
          !element.querySelector(control)
      )
      .map(window.controlsOf.html);
  }, CONTROL);

/**
 * Presses Tab from the top of the page until the focus comes round. Returns
 * whether it did, the controls it never got to, and those that look the same
 * with the focus as without it. A text field shows its caret.
 */
export const walk = async (page, most = 250) => {
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; }' });
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    const drawn = (element) =>
      [null, '::before', '::after']
        .map((part) => {
          const style = getComputedStyle(element, part);
          return [
            style.outlineStyle === 'none' ? '' : style.outline,
            style.boxShadow,
            style.backgroundColor,
            style.borderColor,
            style.opacity,
            style.textDecorationLine,
          ].join(' ');
        })
        .join('; ');
    const parts = (element) => [
      element,
      ...(element.parentElement ? [element.parentElement] : []),
      ...Array.from(element.querySelectorAll('*')).slice(0, 12),
    ];
    const { all, nameOf } = window.controlsOf;
    const plain = new Map();
    const keep = () =>
      all().forEach((element) => {
        if (!plain.has(element)) plain.set(element, parts(element).map(drawn));
      });
    keep();
    const wanted = all().filter((element) => !element.matches(':disabled, [tabindex="-1"]'));
    const stops = [];
    window.tabWalk = {
      stop: () => {
        const element = document.activeElement;
        if (!element || element === document.body) return 'out';
        if (stops.some((one) => one.element === element)) return 'again';
        const before = plain.get(element);
        const now = parts(element).map(drawn);
        stops.push({
          element,
          seen:
            !before ||
            element.matches('input, textarea, [contenteditable="true"]') ||
            now.some((one, index) => one !== before[index]),
        });
        return 'on';
      },
      result: () => ({
        missed: wanted
          .filter((element) => element.isConnected && !stops.some((one) => one.element === element))
          .map(nameOf),
        unseen: stops.filter(({ seen }) => !seen).map(({ element }) => nameOf(element)),
        stops: stops.length,
      }),
    };
  });
  let round = false;
  let outside = 0;
  for (let index = 0; index < most && !round; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await page.keyboard.press('Tab');
    // eslint-disable-next-line no-await-in-loop
    const at = await page.evaluate(() => window.tabWalk.stop());
    if (at === 'out') outside += 1;
    round = at === 'again' || outside > 1;
  }
  return { round, ...(await page.evaluate(() => window.tabWalk.result())) };
};

/**
 * Keeps what live regions give a screen reader to say, in `window.said`: the
 * whole of a region that was there before, or with `aria-atomic="false"` what
 * is new in it, each time text comes or changes there while it is neither off
 * nor busy. A region that comes with its text is an `alert` or stays unsaid,
 * and what is in an inner region belongs to that one alone.
 */
export const listen = (context) =>
  context.addInitScript(() => {
    window.said = [];
    const REGION = '[role="status"], [role="alert"], [aria-live]';
    const regions = new Set();
    /** The words that were there already, by their text node. */
    const known = new WeakMap();
    const wordsOf = (region) => {
      const texts = document.createTreeWalker(region, NodeFilter.SHOW_TEXT);
      /** @type {Text[]} */
      const words = [];
      while (texts.nextNode()) {
        const word = /** @type {Text} */ (texts.currentNode);
        if (word.parentElement.closest(REGION) === region) words.push(word);
      }
      return words;
    };
    const read = () => {
      document.querySelectorAll(REGION).forEach((region) => {
        const live =
          region.getAttribute('aria-live') ??
          (region.getAttribute('role') === 'alert' ? 'assertive' : 'polite');
        const first = !regions.has(region);
        regions.add(region);
        // Nothing is said of a busy region until it is done.
        if (region.getAttribute('aria-busy') === 'true') return;
        const words = wordsOf(region);
        const fresh = words.filter((word) => known.get(word) !== word.data);
        fresh.forEach((word) => known.set(word, word.data));
        if (live === 'off' || (first && live !== 'assertive')) return;
        const whole = region.getAttribute('aria-atomic') !== 'false';
        const text = (fresh.length > 0 && whole ? words : fresh)
          .map(({ data }) => data)
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (text) window.said.push({ text, live });
      });
    };
    new MutationObserver(read).observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['role', 'aria-live', 'aria-busy'],
    });
  });
