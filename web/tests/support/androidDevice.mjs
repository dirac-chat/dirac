// What the Android suite (android.app.mjs) leaves on the device it runs on:
// the emulators are shared between runs, so it takes away what it put there
// and never what it found.

/**
 * Shell commands, run as root, that put the certificate authority pushed to
 * `pushed` in place at `target`. They print one word last: `placed` when they
 * installed it, `reused` when `target` already held exactly these bytes (the
 * suite's own authority, left by a run that could not take it away), and
 * `occupied` when it held another authority, which is never replaced.
 *
 * The copy is written under a temporary name in the same folder, sealed
 * (`seal`, given that name: owner and mode on a device), and renamed into
 * place, so a run stopped part way, or a full disk, never leaves part of a
 * file under the authority's name. An empty file there is what such a cut
 * copy left before this rule, not an authority: it is replaced. `prepare`
 * makes the folder ready, `settle` runs once the file is in place (the
 * SELinux labels on a device). The pushed copy is removed whatever happens.
 *
 * @param {{ pushed: string, target: string, prepare?: string, seal?: (file: string) => string, settle?: string }} options
 */
export const authorityScript = ({
  pushed,
  target,
  prepare = '',
  seal = () => 'true',
  settle = 'true',
}) => {
  const partial = `${target}.dirac-partial`;
  return [
    `rm -f '${partial}'`,
    `if [ -s '${target}' ] && cmp -s '${pushed}' '${target}'; then outcome=reused`,
    `elif [ -s '${target}' ]; then outcome=occupied`,
    `elif { ${prepare || 'true'}; } && cp '${pushed}' '${partial}' && ${seal(
      partial
    )} && mv -f '${partial}' '${target}' && { ${settle}; }; then outcome=placed`,
    `else rm -f '${partial}'; outcome=failed; fi`,
    `rm -f '${pushed}'`,
    'echo $outcome',
  ].join('; ');
};

/**
 * How to take the authority at `target` off the device `serial` by hand.
 *
 * @param {string} target
 * @param {string} [serial]
 */
export const removeByHand = (target, serial) => {
  const adb = serial ? `adb -s ${serial}` : 'adb';
  return `${adb} root && ${adb} shell rm ${target} && ${adb} unroot`;
};

/**
 * What [`authorityScript`] printed, as whether this run installed the
 * authority (and so takes it away when it ends). Another authority at
 * `target` stops the run, with what to do about it.
 *
 * @param {string} output
 * @param {{ target: string, serial?: string }} where
 */
export const authorityOutcome = (output, { target, serial }) => {
  const outcome = output.trim().split(/\s+/).pop();
  if (outcome === 'placed') return { installed: true };
  if (outcome === 'reused') return { installed: false };
  if (outcome === 'occupied') {
    throw new Error(
      `${target} on this device holds a certificate authority that is not the suite's own (ANDROID_TEST_TLS_CA), and the https step does not replace it. If no one on this device needs it, remove it with \`${removeByHand(
        target,
        serial
      )}\` and run again.`
    );
  }
  throw new Error(`the test authority was not installed: ${output.trim()}`);
};

/**
 * The starts of the names of the files the suite saves or puts in shared
 * storage: what it downloads (Android adds a suffix to each), and the
 * pictures and the video it shares from there.
 */
export const savedNames = [
  'phone-notes',
  'sunset',
  'recovery-key',
  'dirac-keys',
  'large-copy',
  'sealed-large',
  'dirac-share-',
  'dirac-fixture-',
  'dirac-video-',
];

/**
 * The files of `after` (paths in shared storage) that this run left: not in
 * `before`, the listing from its start, and named as the suite names what it
 * saves. A file the device had before the run, or one the suite does not
 * make, stays.
 */
export const leftByRun = (before, after, names = savedNames) => {
  const had = new Set(before);
  return after.filter((path) => {
    const name = path.slice(path.lastIndexOf('/') + 1);
    return !had.has(path) && names.some((start) => name.startsWith(start));
  });
};

/**
 * The devices `android` (Playwright's) finds. Listing them asks every device
 * adb knows, so one beside this run's that starts or stops at that moment
 * fails the whole list: it is asked again, up to `tries` times.
 */
export const androidDevices = async (android, { tries = 10, pause = 1_000 } = {}) => {
  for (let tried = 1; ; tried += 1) {
    /* eslint-disable no-await-in-loop */
    try {
      return await android.devices();
    } catch (error) {
      if (tried >= tries) throw error;
      await new Promise((resolve) => {
        setTimeout(resolve, pause);
      });
    }
    /* eslint-enable no-await-in-loop */
  }
};
