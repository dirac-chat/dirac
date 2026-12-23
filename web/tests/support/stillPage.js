// Fixes what differs from one load of a page to the next: the clock, random
// values and everything that moves. A classic script, the first of the page,
// so that no module reads the real ones.
//
// Time stands at `START` until `window.stillPage.settle()` or `.pass(ms)`
// moves it; timers and animation frames run in their order as it passes. What
// the browser itself does (loading, layout, observers) goes on by itself.
(() => {
  /** Thursday, 12 March 2026, 17:30 UTC. */
  const START = 1773336600000;
  const real = {
    Date: window.Date,
    setTimeout: window.setTimeout.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    fetch: window.fetch.bind(window),
  };

  let now = 0;
  let nextId = 1;
  let order = 0;
  const waiting = new Map();
  const add = (run, delay, every) => {
    const id = nextId;
    nextId += 1;
    order += 1;
    waiting.set(id, { run, at: now + Math.max(0, Number(delay) || 0), every, order });
    return id;
  };
  const drop = (id) => {
    waiting.delete(Number(id));
  };
  const call = (run, args) => {
    try {
      if (typeof run === 'function') run(...args);
    } catch (error) {
      real.setTimeout(() => {
        throw error;
      }, 0);
    }
  };
  const FRAME = 16;
  window.setTimeout = (run, delay, ...args) => add(() => call(run, args), delay);
  window.setInterval = (run, delay, ...args) =>
    add(() => call(run, args), delay, Math.max(1, Number(delay) || 0));
  window.requestAnimationFrame = (run) => add(() => call(run, [now]), FRAME - (now % FRAME));
  window.requestIdleCallback = (run) =>
    add(() => call(run, [{ didTimeout: false, timeRemaining: () => 10 }]), 1);
  window.clearTimeout = drop;
  window.clearInterval = drop;
  window.cancelAnimationFrame = drop;
  window.cancelIdleCallback = drop;

  class StillDate extends real.Date {
    constructor(...args) {
      if (args.length === 0) super(START + now);
      else super(...args);
    }

    static now() {
      return START + now;
    }
  }
  // What was made by the browser is a date of the page's all the same.
  Object.defineProperty(StillDate, Symbol.hasInstance, {
    value: (value) => value instanceof real.Date,
  });
  Object.defineProperty(StillDate, 'name', { value: 'Date' });
  window.Date = StillDate;
  const format = Intl.DateTimeFormat.prototype.formatToParts;
  Intl.DateTimeFormat.prototype.formatToParts = function formatToParts(date) {
    return format.call(this, date ?? START + now);
  };
  performance.now = () => now;

  // The same numbers in the same order on every load (mulberry32).
  let seed = 20260312;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  Math.random = random;
  crypto.getRandomValues = (into) => {
    const bytes = new Uint8Array(into.buffer, into.byteOffset, into.byteLength);
    for (let at = 0; at < bytes.length; at += 1) bytes[at] = Math.floor(random() * 256);
    return into;
  };
  crypto.randomUUID = () => {
    const hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, '0')
    ).join('');
    return hex.replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/, '$1-$2-4$3-8$4-$5');
  };

  // Every animation is over as it begins, and the caret does not blink.
  const style = document.createElement('style');
  style.textContent = `*, *::before, *::after {
    animation-delay: 0s !important;
    animation-duration: 0s !important;
    animation-iteration-count: 1 !important;
    transition-delay: 0s !important;
    transition-duration: 0s !important;
    scroll-behavior: auto !important;
    caret-color: transparent !important;
  }`;
  document.head.append(style);
  const { animate } = Element.prototype;
  Element.prototype.animate = function instant(frames, options) {
    const effect = typeof options === 'number' ? { duration: options } : { ...options };
    const animation = animate.call(this, frames, {
      ...effect,
      duration: 0,
      delay: 0,
      iterations: 1,
    });
    return animation;
  };
  const { scrollTo } = Element.prototype;
  const instantScroll = (method) =>
    function scroll(...args) {
      const [first] = args;
      const instant = first && typeof first === 'object' && { ...first, behavior: 'auto' };
      return instant ? method.call(this, instant) : method.apply(this, args);
    };
  Element.prototype.scrollTo = instantScroll(scrollTo);
  Element.prototype.scrollBy = instantScroll(Element.prototype.scrollBy);
  Element.prototype.scrollIntoView = instantScroll(Element.prototype.scrollIntoView);

  // What the browser works on for the page, which no change shows until it is
  // done: requests, modules (the build passes each here), stored data,
  // digests and decoded pictures.
  let loading = 0;
  const loaded = () => {
    loading -= 1;
  };
  const load = (promise) => {
    loading += 1;
    promise.then(loaded, loaded);
    return promise;
  };
  const tracked = (owner, name) => {
    const method = owner?.[name];
    if (!method) return;
    owner[name] = function track(...args) {
      return load(method.apply(this, args));
    };
  };
  window.fetch = (...args) => load(real.fetch(...args));
  tracked(window, 'createImageBitmap');
  tracked(HTMLImageElement.prototype, 'decode');
  tracked(Response.prototype, 'blob');
  tracked(Response.prototype, 'json');
  tracked(Response.prototype, 'arrayBuffer');
  tracked(window.SubtleCrypto?.prototype, 'digest');
  const heard = (target, ...events) =>
    load(
      new Promise((resolve) => {
        events.forEach((event) => target.addEventListener(event, resolve, { once: true }));
      })
    );
  // React does its work in messages it sends itself.
  const { MessageChannel } = window;
  window.MessageChannel = class extends MessageChannel {
    constructor() {
      super();
      [
        [this.port1, this.port2],
        [this.port2, this.port1],
      ].forEach(([from, to]) => {
        const post = from.postMessage;
        from.postMessage = (...args) => {
          heard(to, 'message');
          return post.apply(from, args);
        };
      });
    }
  };
  const { open } = IDBFactory.prototype;
  IDBFactory.prototype.open = function track(...args) {
    const request = open.apply(this, args);
    heard(request, 'success', 'error', 'blocked');
    return request;
  };
  const { transaction } = IDBDatabase.prototype;
  IDBDatabase.prototype.transaction = function track(...args) {
    const made = transaction.apply(this, args);
    heard(made, 'complete', 'abort', 'error');
    return made;
  };
  // What the page changes shows that it is not settled yet. Which lazy pictures
  // the browser loads hangs on the connection it finds: here it loads all.
  let changes = 0;
  new MutationObserver((records) => {
    changes += records.length;
    document.querySelectorAll('img[loading="lazy"]').forEach((image) => {
      image.loading = 'eager';
    });
  }).observe(document, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  });

  /** Lets what is queued already run, and draws nothing. */
  const worked = (ms = 0) =>
    new Promise((resolve) => {
      real.setTimeout(() => resolve(undefined), ms);
    });
  /** Lets the browser draw a frame, which tells observers and listeners. */
  const drawn = async () => {
    await new Promise((resolve) => {
      real.requestAnimationFrame(resolve);
    });
    await worked();
  };
  const pictures = () =>
    Array.from(document.images).filter((image) => image.src && !image.complete).length;

  /** Lets `ms` pass: what is due runs in its order, what it starts too. */
  const pass = async (ms) => {
    const until = now + ms;
    for (;;) {
      let due;
      waiting.forEach((one, id) => {
        if (one.at > until) return;
        if (!due || one.at < due.one.at || (one.at === due.one.at && one.order < due.one.order)) {
          due = { one, id };
        }
      });
      if (!due) break;
      now = Math.max(now, due.one.at);
      if (due.one.every) {
        order += 1;
        due.one.at = now + due.one.every;
        due.one.order = order;
      } else waiting.delete(due.id);
      due.one.run();
      // Promises settle between two timers, as they do in a browser.
      // eslint-disable-next-line no-await-in-loop
      await null;
    }
    now = until;
  };

  /**
   * Moves the clock on until nothing changes any more: no change of the page
   * and nothing loading, over `quiet` rounds. The clock waits for whatever
   * loads, so that how long it takes makes no difference. Together the quiet
   * rounds are longer than React holds back what replaces a fallback (300
   * ms). Resolves to nothing then, or to what still moves after `limit` real
   * milliseconds.
   */
  const settle = async ({ step = 100, quiet = 4, limit = 15000 } = {}) => {
    const began = real.Date.now();
    let still = 0;
    let before = changes;
    await drawn();
    for (;;) {
      const busy = {
        loading,
        pictures: pictures(),
        fonts: document.fonts.status === 'loading' ? 1 : 0,
        page: document.readyState === 'complete' ? 0 : 1,
      };
      const moving = { changes: changes - before, ...busy };
      before = changes;
      const moves = Object.values(moving).some((count) => count > 0);
      if (!moves && still === quiet) return undefined;
      still = moves ? 0 : still + 1;
      if (Object.values(busy).some((count) => count > 0)) {
        // eslint-disable-next-line no-await-in-loop
        await worked(4);
      } else {
        // eslint-disable-next-line no-await-in-loop
        await pass(step);
        // Without a change there is nothing new to draw, until the last look.
        // eslint-disable-next-line no-await-in-loop
        await (moves || still === quiet ? drawn() : worked());
      }
      if (real.Date.now() - began > limit) return JSON.stringify(moving);
    }
  };

  window.stillPage = { START, pass, settle, load, now: () => START + now };
})();
