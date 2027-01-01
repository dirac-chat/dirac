// A browser that gets no time at all, as on a computer that sleeps or is far too busy.

import { execFileSync } from 'node:child_process';

/**
 * Those below `root` in what `ps -axo pid=,ppid=,comm=` lists, whose program `name` fits.
 *
 * @param {string} listed
 * @param {number} root
 * @param {RegExp} name
 */
export const processesBelow = (listed, root, name) => {
  const all = listed
    .split('\n')
    .map((line) => line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/))
    .filter((parts) => parts !== null)
    .map(([, pid, parent, program]) => ({ pid: Number(pid), parent: Number(parent), program }));
  const below = (pid) =>
    all.filter(({ parent }) => parent === pid).flatMap((one) => [one, ...below(one.pid)]);
  return below(root)
    .filter(({ program }) => name.test(program))
    .map(({ pid }) => pid);
};

/** Has all browsers this process started stand still. Gives back what lets them go on. */
export const standStill = () => {
  const listed = execFileSync('ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8' });
  const all = processesBelow(listed, process.pid, /chrom/i);
  if (all.length === 0) throw new Error('no browser is found');
  const tell = (signal) =>
    all.forEach((pid) => {
      try {
        process.kill(pid, signal);
      } catch (error) {
        // One that has ended since.
        if (error.code !== 'ESRCH') throw error;
      }
    });
  const goOn = () => {
    process.off('exit', goOn);
    tell('SIGCONT');
  };
  // None is left so, whatever becomes of the test.
  process.on('exit', goOn);
  tell('SIGSTOP');
  return goOn;
};
