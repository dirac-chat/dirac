// What a page asks the browser to show as a notification and to play as a
// sound, kept in the page for a suite to read: no suite can see a system's
// own notifications. `noticed` reads them, `press` clicks one as a person
// does.

/**
 * Puts recorders in the place of the browser's notifications and sounds.
 * `permission` is what the person answered the browser's question.
 * `refuses` plays a browser that has notifications and shows none from a
 * page, as Chrome on Android. `worker` plays a service worker that shows them:
 * what it has on the screen outlives the page.
 */
const record = ({ permission = 'granted', refuses = false, worker = false }) => {
  if (window.testNotifications) return;
  window.testNotifications = [];
  if (worker && window.location.origin !== 'null') {
    const LEFT = 'test worker notices';
    const all = () => JSON.parse(localStorage.getItem(LEFT) ?? '[]');
    const keep = (notices) => localStorage.setItem(LEFT, JSON.stringify(notices));
    const showNotification = async (title, options) =>
      keep([...all().filter(({ tag }) => tag !== options.tag), { ...options, title }]);
    const active = {
      postMessage({ type, notices }, [port] = []) {
        if (type === 'knowsNotices') port.postMessage(true);
        if (type === 'showNotices') {
          notices.forEach(({ title, options }) => showNotification(title, options));
        }
      },
    };
    const registration = {
      active,
      showNotification,
      getNotifications: async (filter) =>
        all()
          .filter((one) => !filter || one.tag === filter.tag)
          .map((one) => ({
            ...one,
            close: () => keep(all().filter((other) => other.tag !== one.tag)),
          })),
    };
    Object.defineProperty(navigator, 'serviceWorker', {
      value: Object.assign(new EventTarget(), {
        controller: active,
        ready: Promise.resolve(registration),
        getRegistration: async () => registration,
        register: async () => registration,
      }),
    });
    window.workerNotices = all;
    window.pressWorkerNotice = async (named) => {
      const { tag, data } = all().find(({ title }) => title === named);
      keep(all().filter((one) => one.tag !== tag));
      const { port1, port2 } = new MessageChannel();
      const taken = new Promise((resolve) => {
        port1.onmessage = () => resolve(true);
      });
      navigator.serviceWorker.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'noticeClicked', opens: data },
          ports: [port2],
        })
      );
      return taken;
    };
  }
  window.testSounds = [];
  class Recorded {
    static permission = permission;

    static requestPermission = async () => permission;

    constructor(title, options) {
      if (refuses) throw new TypeError("Failed to construct 'Notification': Illegal constructor.");
      Object.assign(this, { title, ...options });
      // One with the tag of another takes its place on the screen.
      window.testNotifications
        .filter((other) => other.tag === options?.tag)
        .forEach((other) => Object.assign(other, { replaced: true }));
      window.testNotifications.push(this);
      queueMicrotask(() => /** @type {any} */ (this).onshow?.(new Event('show')));
    }

    close() {
      Object.assign(this, { closed: true });
    }
  }
  window.Notification = /** @type {any} */ (Recorded);
  HTMLMediaElement.prototype.play = function play() {
    const source = this.currentSrc || this.querySelector('source')?.src || '';
    window.testSounds.push(/invite/.test(source) ? 'invite' : 'message');
    return Promise.resolve();
  };
};

/** For every page opened in the context from now on. */
export const recordNotices = (context, options = {}) => context.addInitScript(record, options);

/** The notifications on the person's screen now, oldest first. */
export const noticed = (page) =>
  page.evaluate(() =>
    window.testNotifications
      .filter(({ closed, replaced }) => !closed && !replaced)
      .map(({ title, body }) => `${title}: ${body}`)
  );

/** Every notification there was, whether it is still there or not. */
export const everNoticed = (page) =>
  page.evaluate(() => window.testNotifications.map(({ title, body }) => `${title}: ${body}`));

/** The notifications the played service worker has on the screen. */
export const noticedByWorker = (page) =>
  page.evaluate(() => window.workerNotices().map(({ title, body }) => `${title}: ${body}`));

/** The person clicks one of those; it waits for the page to take it. */
export const pressByWorker = (page, title) =>
  page.evaluate((named) => window.pressWorkerNotice(named), title);

/** The sounds played so far. */
export const heard = (page) => page.evaluate(() => window.testSounds.slice());

/** The person clicks the newest notification with this title. */
export const press = (page, title) =>
  page.evaluate((named) => {
    const found = window.testNotifications.findLast(
      (one) => one.title === named && !one.closed && !one.replaced
    );
    if (!found) throw new Error(`No notification of ${named}`);
    found.onclick?.(new Event('click'));
  }, title);
