import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { LATE_MS, followAppRestart } from './appRestart';
import { INSTALL_HOLD_LIMIT_MS } from '../utils/updateHold';

const OWN = 100;

const tab = () => {
  let word: (word: boolean | 'restart') => void = () => undefined;
  let connection: (state: 'open' | 'lost') => void = () => undefined;
  const page = { served: OWN as number | undefined | 'away', reloads: 0, backs: 0 };
  const { state } = followAppRestart({
    hearRestart: (hear) => {
      word = hear;
    },
    hearConnection: (hear) => {
      connection = hear;
    },
    servedBuild: async () => {
      if (page.served === 'away') throw new Error('away');
      return page.served;
    },
    build: OWN,
    reload: () => {
      page.reloads += 1;
    },
    back: () => {
      page.backs += 1;
    },
  });
  return {
    page,
    state,
    word: (now: boolean | 'restart') => word(now),
    connection: (now: 'open' | 'lost') => connection(now),
  };
};
/** Lets what the page asked be answered, and time go by. */
const pass = async (ms: number) => {
  for (let at = 0; at < ms; at += 1_000) {
    mock.timers.tick(Math.min(1_000, ms - at));
    // eslint-disable-next-line no-await-in-loop
    for (let turn = 0; turn < 6; turn += 1) await Promise.resolve();
  }
};

test('a tab waits for the app and goes on in the new version', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { page, state, word, connection } = tab();
    word(true);
    assert.equal(state(), 'installing');
    page.served = 'away';
    connection('lost');
    assert.equal(state(), 'restarting');
    await pass(40_000);
    assert.equal(state(), 'restarting');
    assert.equal(page.reloads, 0);
    page.served = 200;
    await pass(3_000);
    assert.equal(page.reloads, 1, 'it reloads once');
    assert.equal(state(), 'restarting', 'nothing shows before the new page');
  } finally {
    mock.timers.reset();
  }
});

test('the same version is gone on with once the backend is reached', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    // eslint-disable-next-line no-restricted-syntax
    for (const served of [OWN, undefined]) {
      const { page, state, word, connection } = tab();
      word('restart');
      assert.equal(state(), 'restarting');
      page.served = 'away';
      connection('lost');
      // eslint-disable-next-line no-await-in-loop
      await pass(5_000);
      page.served = served;
      // eslint-disable-next-line no-await-in-loop
      await pass(5_000);
      assert.equal(state(), 'restarting', 'not before the backend answers');
      connection('open');
      // eslint-disable-next-line no-await-in-loop
      await pass(1_000);
      assert.equal(state(), undefined);
      assert.deepEqual([page.reloads, page.backs], [0, 1]);
    }
  } finally {
    mock.timers.reset();
  }
});

test('an app that stays away is said to, and is still waited for', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { page, state, word, connection } = tab();
    word(true);
    page.served = 'away';
    connection('lost');
    await pass(LATE_MS);
    assert.equal(state(), 'late');
    await pass(60_000);
    page.served = 200;
    await pass(3_000);
    assert.equal(page.reloads, 1);
  } finally {
    mock.timers.reset();
  }
});

test('an update that is not installed after all ends it', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { state, word, connection } = tab();
    word(true);
    word(false);
    assert.equal(state(), undefined);
    // The word that it ended was missed.
    word(true);
    await pass(INSTALL_HOLD_LIMIT_MS);
    assert.equal(state(), undefined);
    // A connection lost for another reason is not a restart.
    connection('lost');
    assert.equal(state(), undefined);
  } finally {
    mock.timers.reset();
  }
});
