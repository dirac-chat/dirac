// Steps a suite takes after a failure (a screenshot, a dump of the page)
// talk to a page that may have stopped answering: each is given a while,
// and the cleanup after them runs whatever they do.

/**
 * What `step` gives, or `fallback` if it fails or has not settled within
 * `ms` milliseconds. The timer never holds the process open.
 */
export const within = (step, ms, fallback = undefined) =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    timer.unref?.();
    Promise.resolve()
      .then(step)
      .then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        () => {
          clearTimeout(timer);
          resolve(fallback);
        }
      );
  });
