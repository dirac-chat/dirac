// A Firefox as the user has it, with the profile it makes itself at its first
// start in the home folder it is given: Playwright's own would neither make
// one nor look for it there. Driven over WebDriver BiDi, which Firefox has
// built in.
import { spawn } from 'node:child_process';

/** Opens `address` in the Firefox at `path`; `urls()` is what its tabs show. */
export const openFirefox = async (path, address) => {
  const firefox = spawn(path, ['--headless', '--remote-debugging-port=0', address], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const server = await new Promise((resolve, reject) => {
    let said = '';
    firefox.stderr.on('data', (data) => {
      said += data;
      const found = /WebDriver BiDi listening on (ws:\S+)/.exec(said)?.[1];
      if (found) resolve(found);
    });
    firefox.on('exit', (code) => reject(new Error(`Firefox ended (${code}): ${said}`)));
  });
  const socket = new WebSocket(`${server}/session`);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  const waiting = new Map();
  let last = 0;
  socket.onmessage = ({ data }) => {
    const answer = JSON.parse(data);
    const asked = waiting.get(answer.id);
    waiting.delete(answer.id);
    if (answer.type === 'error') asked?.reject(new Error(answer.message));
    else asked?.resolve(answer.result);
  };
  const ask = (method, params) =>
    new Promise((resolve, reject) => {
      last += 1;
      waiting.set(last, { resolve, reject });
      socket.send(JSON.stringify({ id: last, method, params }));
    });
  await ask('session.new', { capabilities: {} });
  return {
    urls: async () =>
      (await ask('browsingContext.getTree', { maxDepth: 0 })).contexts.map(({ url }) => url),
    close: async () => {
      const ended = new Promise((resolve) => {
        firefox.removeAllListeners('exit');
        firefox.on('exit', resolve);
      });
      firefox.kill();
      await ended;
    },
  };
};
