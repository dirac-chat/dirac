// An iPad as the iPad app's page sees it, in Playwright's WebKit: its user
// agent, its touch screen as the main pointer, no `contextmenu` from a held
// finger, a trackpad that comes and goes, and the edges the system draws on.

/** The iPad app's own user agent (`src-tauri/src/ios_webview.rs`). */
export const IPAD_AGENT =
  'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';

export const LANDSCAPE = { width: 1376, height: 1032 };
export const PORTRAIT = { width: 1032, height: 1376 };

/**
 * What a page needs before its first script to take this browser for an iPad.
 * WebKit for Linux has no `-webkit-touch-callout`, by which the app knows an
 * engine that sends no `contextmenu` for a finger, and calls itself Linux.
 */
export const beAnIPad = (context) =>
  context.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPad' });
    Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { get: () => 5 });
    const supports = CSS.supports.bind(CSS);
    CSS.supports = (...query) =>
      query[0] === '-webkit-touch-callout' || Reflect.apply(supports, CSS, query);
    // `any-hover` once a trackpad is there (`attachTrackpad`).
    const real = window.matchMedia.bind(window);
    window.matchMedia = (query) => {
      const trackpad = sessionStorage.getItem('test:trackpad') === '1';
      return real(
        trackpad
          ? query.replace(/\(any-hover: hover\)|\(any-pointer: fine\)/g, '(min-width: 0px)')
          : query
      );
    };
  });

/**
 * A trackpad beside the touch screen: `any-hover` and `any-pointer: fine`
 * match, the main pointer stays the finger. Playwright cannot set this, so
 * the page's style rules that ask are answered. The page loads again.
 */
export const attachTrackpad = async (page) => {
  await page.evaluate(() => sessionStorage.setItem('test:trackpad', '1'));
  await page.reload();
};
export const answerTrackpadStyles = (page) =>
  page.evaluate(() => {
    let answered = 0;
    const answer = (rules) => {
      for (const rule of rules) {
        if (rule instanceof CSSMediaRule && rule.media.mediaText.includes('any-hover: hover')) {
          rule.media.mediaText = rule.media.mediaText.replace(
            /\(any-hover: hover\)|\(any-pointer: fine\)/g,
            '(min-width: 0px)'
          );
          answered += 1;
        }
        if ('cssRules' in rule) answer(rule.cssRules);
      }
    };
    [...document.styleSheets].forEach((sheet) => {
      try {
        answer(sheet.cssRules);
      } catch {
        // Another site's sheet.
      }
    });
    return answered;
  });

/**
 * A finger, moved step by step. WebKit has no protocol for one that is held
 * or moved, so the page gets the events it would make; a click follows only
 * where the page did not take the touch.
 */
export const finger = (page) => {
  const send = (type, x, y) =>
    page.evaluate(
      ([kind, clientX, clientY]) => {
        const w = /** @type {any} */ (window);
        const down = kind === 'down';
        if (down) {
          const target = document.elementFromPoint(clientX, clientY);
          w.testFinger = { target, x: clientX, y: clientY, moved: false };
        }
        const { target, x: x0, y: y0 } = w.testFinger;
        if (Math.hypot(clientX - x0, clientY - y0) > 10) w.testFinger.moved = true;
        const names = {
          down: ['pointerdown', 'touchstart'],
          move: ['pointermove', 'touchmove'],
          up: ['pointerup', 'touchend'],
        }[kind];
        const point = { clientX, clientY, bubbles: true, cancelable: true, composed: true };
        target.dispatchEvent(
          new PointerEvent(names[0], {
            ...point,
            pointerType: 'touch',
            pointerId: 71,
            isPrimary: true,
            buttons: kind === 'up' ? 0 : 1,
          })
        );
        const touch = { identifier: 71, target, clientX, clientY, pageX: clientX, pageY: clientY };
        const event = new Event(names[1], { bubbles: true, cancelable: true, composed: true });
        Object.defineProperties(event, {
          touches: { value: kind === 'up' ? [] : [touch] },
          targetTouches: { value: kind === 'up' ? [] : [touch] },
          changedTouches: { value: [touch] },
        });
        const free = target.dispatchEvent(event);
        if (kind === 'up' && free && !w.testFinger.moved && target.isConnected) {
          target.dispatchEvent(new MouseEvent('click', { ...point, detail: 1, view: window }));
        }
      },
      [type, x, y]
    );
  const middle = async (locator) => {
    // Where it stands once it stands still: a hold on what moves is given up.
    let box = await locator.boundingBox();
    for (let still = 0; still < 3; ) {
      await page.waitForTimeout(150);
      const now = await locator.boundingBox();
      still = JSON.stringify(now) === JSON.stringify(box) ? still + 1 : 0;
      box = now;
    }
    if (!box) throw new Error(`not on screen: ${locator}`);
    return [box.x + box.width / 2, box.y + box.height / 2];
  };
  return {
    down: (x, y) => send('down', x, y),
    move: (x, y) => send('move', x, y),
    up: (x, y) => send('up', x, y),
    /** Holds `locator` for `ms` and lets go. */
    async hold(locator, ms = 700) {
      const [x, y] = await middle(locator);
      await send('down', x, y);
      await page.waitForTimeout(ms);
      await send('up', x, y);
    },
    /** A swipe up or down that starts on `locator`. */
    async swipe(locator, dy) {
      const [x, y] = await middle(locator);
      await send('down', x, y);
      for (let step = 1; step <= 6; step += 1) await send('move', x, y + (dy * step) / 6);
      await page.waitForTimeout(700);
      await send('up', x, y + dy);
    },
    async tap(locator) {
      const [x, y] = await middle(locator);
      await page.touchscreen.tap(x, y);
    },
  };
};

/** The edges an iPad keeps for itself: the clock or window buttons, the home bar. */
export const setSafeArea = (page, { top = 0, bottom = 0 }) =>
  page.evaluate(
    ([above, below]) => {
      document.documentElement.style.setProperty('--safe-area-top', `${above}px`);
      document.documentElement.style.setProperty('--safe-area-bottom', `${below}px`);
    },
    [top, bottom]
  );

/** Every control that reaches into those edges, unless it scrolls there. */
export const controlsAtEdges = (page, { top = 0, bottom = 0 }) =>
  page.evaluate(
    ([above, below]) => {
      const scrolls = (element) => {
        for (let at = element.parentElement; at; at = at.parentElement) {
          if (/auto|scroll/.test(getComputedStyle(at).overflowY)) return true;
        }
        return false;
      };
      return [
        ...document.querySelectorAll('button, a, input, textarea, [contenteditable="true"]'),
      ].flatMap((element) => {
        const box = element.getBoundingClientRect();
        if (box.width < 2 || box.height < 2) return [];
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        if (!hit || !(element.contains(hit) || hit.contains(element)) || scrolls(element))
          return [];
        if (box.top >= above - 0.5 && box.bottom <= window.innerHeight - below + 0.5) return [];
        return [
          `${element.getAttribute('aria-label') ?? element.textContent?.slice(0, 30)} ` +
            `${Math.round(box.top)}-${Math.round(box.bottom)}`,
        ];
      });
    },
    [top, bottom]
  );
