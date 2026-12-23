import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { CHRISTMAS_KEY, Christmas, createChristmas, seasonEnd } from './christmasSeason';

const zone = process.env.TZ;
afterEach(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

const HOUR = 3_600_000;

/** One device: its clock and its storage, which all its windows share. */
const device = (now: number) => {
  const stored = new Map<string, string>();
  const shared = { now, broken: false, stored };
  const windows: { stored: (key: string | null) => void }[] = [];

  const open = () => {
    const timers = new Map<number, { run: () => void; at: number }>();
    let nextTimer = 1;
    let back = () => {};
    const shown: Christmas[] = [];
    const own: (typeof windows)[number] = { stored: () => {} };
    windows.push(own);
    const store = createChristmas({
      now: () => shared.now,
      storage: () => ({
        getItem: (key) => {
          if (shared.broken) throw new Error('no storage');
          return stored.get(key) ?? null;
        },
        setItem: (key, value) => {
          if (shared.broken) throw new Error('no storage');
          stored.set(key, value);
          // As a browser does: every window hears of it but the one that wrote.
          windows.filter((other) => other !== own).forEach((other) => other.stored(key));
        },
      }),
      setTimer: (run, ms) => {
        const id = nextTimer;
        nextTimer += 1;
        timers.set(id, { run, at: shared.now + ms });
        return id;
      },
      clearTimer: (id) => timers.delete(id as number),
      onReturn: (run) => {
        back = run;
      },
      onStored: (run) => {
        own.stored = run;
      },
      show: (state) => shown.push(state),
    });
    return {
      store,
      shown,
      timers,
      comeBack: () => back(),
      /** Time passes with the window open: what is due runs. */
      wait: (ms: number) => {
        shared.now += ms;
        [...timers].forEach(([id, { run, at }]) => {
          if (at > shared.now) return;
          timers.delete(id);
          run();
        });
      },
    };
  };
  return { shared, open };
};

const evening = () => new Date(2026, 11, 24, 18).getTime();

test('there is a theme to the last moment of 26 December, and none after', () => {
  const lastMinute = device(new Date(2026, 11, 26, 23, 59, 59, 999).getTime());
  assert.equal(lastMinute.open().store.get(), 'off');
  assert.equal(device(new Date(2026, 11, 27).getTime()).open().store.get(), 'over');
  assert.equal(device(new Date(2027, 11, 24).getTime()).open().store.get(), 'over', 'this year');
});

test('the day ends when it does where the device is', () => {
  [
    ['Pacific/Kiritimati', '2026-12-26T10:00:00Z'],
    ['Asia/Kolkata', '2026-12-26T18:30:00Z'],
    ['UTC', '2026-12-27T00:00:00Z'],
    ['America/Los_Angeles', '2026-12-27T08:00:00Z'],
  ].forEach(([name, end]) => {
    process.env.TZ = name;
    assert.equal(new Date(seasonEnd()).toISOString(), new Date(end).toISOString(), name);
    const { shared, open } = device(Date.parse(end) - 1);
    const { store, wait } = open();
    assert.equal(store.get(), 'off', name);
    wait(1);
    assert.equal(store.get(), 'over', name);
    assert.equal(shared.now, Date.parse(end));
  });
});

test('an app left open ends it at midnight by its one timer', () => {
  const app = device(evening()).open();
  let heard = 0;
  app.store.subscribe(() => {
    heard += 1;
  });
  app.store.turn(true);
  assert.equal(app.timers.size, 1);
  app.wait(53 * HOUR);
  assert.equal(app.store.get(), 'on');
  app.wait(HOUR);
  assert.equal(app.store.get(), 'over');
  assert.equal(app.timers.size, 0);
  assert.deepEqual([app.shown, heard], [['off', 'on', 'over'], 2]);
});

test('an app that slept over midnight looks when it comes back', () => {
  const { shared, open } = device(evening());
  const app = open();
  shared.now = new Date(2026, 11, 28).getTime();
  assert.equal(app.store.get(), 'off', 'its timer slept too');
  app.comeBack();
  assert.equal(app.store.get(), 'over');
});

test('a clock set forth and back brings back what was chosen', () => {
  const { shared, open } = device(evening());
  const app = open();
  app.store.turn(true);
  shared.now = new Date(2030, 0, 1).getTime();
  app.comeBack();
  assert.equal(app.store.get(), 'over');
  shared.now = evening();
  app.comeBack();
  assert.equal(app.store.get(), 'on');
  assert.equal(app.timers.size, 1);
  app.wait(54 * HOUR);
  assert.equal(app.store.get(), 'over', 'and it still ends');
});

test('a far earlier clock waits no longer than a timer can', () => {
  const app = device(new Date(2026, 0, 1).getTime()).open();
  const [{ at }] = app.timers.values();
  assert.equal(at - new Date(2026, 0, 1).getTime(), 2 ** 31 - 1);
  app.wait(2 ** 31 - 1);
  assert.equal(app.store.get(), 'off');
  assert.equal(app.timers.size, 1, 'and looks again');
});

test('the choice holds in every window at once, and for the next start', () => {
  const { shared, open } = device(evening());
  const [one, two] = [open(), open()];
  let heard = 0;
  two.store.subscribe(() => {
    heard += 1;
  });
  one.store.turn(true);
  assert.deepEqual([one.store.get(), two.store.get(), heard], ['on', 'on', 1]);
  assert.equal(open().store.get(), 'on');
  two.store.turn(false);
  assert.deepEqual([one.store.get(), two.store.get()], ['off', 'off']);
  assert.deepEqual([...shared.stored], [[CHRISTMAS_KEY, 'off']]);
});

test('turning it to what it is tells nobody', () => {
  const app = device(evening()).open();
  let heard = 0;
  const stop = app.store.subscribe(() => {
    heard += 1;
  });
  app.store.turn(false);
  assert.equal(heard, 0);
  stop();
  app.store.turn(true);
  assert.equal(heard, 0, 'nor who left');
});

test('without storage it still turns, in this window', () => {
  const { shared, open } = device(evening());
  shared.broken = true;
  const app = open();
  assert.equal(app.store.get(), 'off');
  app.store.turn(true);
  assert.equal(app.store.get(), 'on');
  app.store.turn(false);
  assert.equal(app.store.get(), 'off');
});
