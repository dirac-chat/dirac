// What a page asks the browser to show as a notification and to play as a
// sound, kept in the page for a suite to read: no suite can see a system's
// own notifications. `noticed` reads them, `press` clicks one as a person
// does.

/**
 * Puts recorders in the place of the browser's notifications and sounds.
 * `permission` is what the person answered the browser's question.
 * `refuses` plays a browser that has notifications and shows none from a
 * page, as Chrome on Android.
 */
const record = ({ permission = 'granted', refuses = false }) => {
  if (window.testNotifications) return;
  window.testNotifications = [];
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
