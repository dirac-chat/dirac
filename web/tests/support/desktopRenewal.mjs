import assert from 'node:assert/strict';
import { installRawLink } from './rawLink.mjs';
import { eventually } from './webdriver.mjs';

// For the suites that end the desktop app while its session is being renewed:
// an account signed in through a `tokenGate`, and a renewal whose answer is
// held back.

/** Commands on a connection of the suite's own; the account is the first's. */
const commands = async (session, steps) => {
  const failed = await session.executeAsync(
    `(${installRawLink})();
     const [steps, done] = arguments;
     let send; let account; let at = 0;
     const next = () => {
       if (at === steps.length) return done(null);
       const [method, params, scoped] = steps[at];
       return send({ t: 'req', id: at + 1, method, params, ...(scoped ? { account } : {}) });
     };
     window.__diracRawLink((down) => {
       if (down.t !== 'res' || down.id !== at + 1) return;
       if (!down.ok) { done(steps[at][0] + ': ' + down.error?.code); return; }
       account = down.result?.account ?? account;
       at += 1;
       next();
     }).then((link) => { send = link.send; next(); }, (error) => done(String(error)));`,
    steps
  );
  assert.equal(failed, null);
  await session.execute('location.reload()');
};

export const signInThrough = (session, server, { user, password }) =>
  commands(session, [
    ['accounts.beginLogin', {}],
    ['auth.discover', { server }, true],
    ['auth.loginPassword', { server, user, password }, true],
  ]);

/** How the backend has the account: `ready`, and what it wants of the user. */
export const standing = (session, userId) =>
  session.executeAsync(
    `(${installRawLink})();
     const [user, done] = arguments;
     let last = 'not there';
     const items = {};
     const look = (value) => {
       if (!value || typeof value !== 'object') return;
       if (value.phase && value.userId === user) items[user] = value;
       Object.values(value).forEach(look);
     };
     setTimeout(() => done(last), 15000);
     window.__diracRawLink((down) => {
       if (down.sub !== 1) return;
       look(down);
       if (items[user]) last = [items[user].phase, items[user].attention].filter(Boolean).join(', ');
     }).then((link) => link.send({ t: 'sub', id: 1, stream: 'accounts', params: {} }));`,
    userId
  );
export const SIGNED_IN = /^ready(, (verify|recover))?$/;

/** Has the session renewed, and resolves, once the homeserver has carried it out, with what lets its answer through. */
export const renewalUnderWay = async (gate) => {
  let release = () => undefined;
  gate.hold = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  const before = gate.renewed;
  gate.expire();
  await eventually(() => gate.renewed > before || undefined, {
    timeout: 90_000,
    what: 'a renewal',
  });
  return release;
};
