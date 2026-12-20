// A suite that printed its result has to end: the rig stops one that has
// not ended 90 s later, and that says nothing of what held it. The steps of
// its teardown go through `teardown()`, and one held for `ms` makes the
// suite say which step it was in and what is still open, and end.

const describe = (handle) => {
  const name = handle?.constructor?.name ?? typeof handle;
  if (name === 'Socket' || name === 'TLSSocket') {
    const local = `${handle.localAddress ?? ''}:${handle.localPort ?? ''}`;
    const remote = handle.remoteAddress
      ? `${handle.remoteAddress}:${handle.remotePort}`
      : `fd ${handle._handle?.fd ?? '?'}`;
    return `${name} ${local} -> ${remote}${handle.destroyed ? ' (destroyed)' : ''}`;
  }
  if (name === 'Server') {
    const address = handle.address?.();
    return `Server ${address && typeof address === 'object' ? address.port : address}`;
  }
  if (name === 'ChildProcess') return `ChildProcess ${handle.pid} ${handle.spawnfile}`;
  return name;
};

/** What holds the process open now, one line. */
export const openHandles = () => {
  // eslint-disable-next-line no-underscore-dangle
  const handles = /** @type {any} */ (process)._getActiveHandles?.() ?? [];
  return [
    ...handles.map(describe),
    ...process.getActiveResourcesInfo().filter((kind) => kind !== 'TTYWrap'),
  ].join(', ');
};

/**
 * The teardown of a suite: `await down.step('name', () => ...)` for each of
 * its steps. Held `ms` after its first step began, the suite reports and
 * exits with 1.
 */
export const teardown = (ms = 60_000) => {
  let current = 'between steps';
  let timer;
  return {
    async step(name, run) {
      timer ??= setTimeout(() => {
        console.error(`FAIL: teardown held ${ms} ms in "${current}"; open: ${openHandles()}`);
        process.exit(1);
      }, ms).unref();
      current = name;
      try {
        return await run();
      } finally {
        current = `after ${name}`;
      }
    },
  };
};
