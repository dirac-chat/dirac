import test from 'node:test';
import assert from 'node:assert/strict';
import { atom, createStore } from 'jotai';
import type { RoomNotificationOverride, RoomNotificationOverrides } from '../notifications/types';
import { makeShownOverrides } from './mutesOfAccount';
import type { RoomNotificationOverridesAtom } from './roomNotificationOverrides';

const [QUIET, OTHER] = ['!quiet:example.org', '!other:example.org'];

/** This device's own, as `roomNotificationOverrides.ts` keeps them, without the storage. */
const ownAtomOf = (first: RoomNotificationOverrides): RoomNotificationOverridesAtom => {
  const kept = atom(first);
  return atom(
    (get) => get(kept),
    (get, set, action) => {
      if (action.type === 'SET_SYNCED') set(kept, action.overrides);
      else {
        const { [action.roomId]: now = {}, ...others } = get(kept);
        const next = Object.fromEntries(
          Object.entries(action.updater(now)).filter(([, value]) => value !== undefined)
        );
        const empty = Object.keys(next).length === 0;
        set(kept, empty ? others : { ...others, [action.roomId]: next });
      }
      return undefined;
    }
  );
};

/** A device that keeps its own to itself, or with `follows` goes by the account's. */
const open = (own: RoomNotificationOverrides = {}, muted = [QUIET], follows = false) => {
  const store = createStore();
  const ownAtom = ownAtomOf(own);
  const asked: string[] = [];
  let answer: Promise<unknown> = Promise.resolve();
  const { shownAtom, mutedAtom } = makeShownOverrides(ownAtom, (roomId) => {
    asked.push(roomId);
    return answer;
  });
  const said = (rooms: string[] | undefined) => store.set(mutedAtom, rooms && new Set(rooms));
  said(follows ? undefined : muted);
  return {
    asked,
    said,
    own: () => store.get(ownAtom),
    shown: () => store.get(shownAtom),
    fail: () => {
      answer = Promise.reject(new Error('out of reach'));
    },
    change: (roomId: string, patch: RoomNotificationOverride) =>
      store.set(shownAtom, {
        type: 'UPDATE',
        roomId,
        updater: (now) => ({ ...now, ...patch }),
      }),
  };
};
const settle = () =>
  new Promise((resolve) => {
    setTimeout(resolve);
  });

test('a room the account mutes shows as muted, and is none of this device s own', () => {
  const here = open({ [QUIET]: { regularMessages: 'ignore' }, [OTHER]: { muted: true } });
  assert.deepEqual(here.shown(), {
    [QUIET]: { regularMessages: 'ignore', muted: true },
    [OTHER]: { muted: true },
  });
  // Another change of the room does not take the mute over.
  here.change(QUIET, { regularMessages: undefined, suppressAtRoom: true });
  assert.deepEqual(here.own(), { [QUIET]: { suppressAtRoom: true }, [OTHER]: { muted: true } });
  assert.deepEqual(here.shown()[QUIET], { suppressAtRoom: true, muted: true });
  assert.deepEqual(here.asked, []);
  // Its end in another app ends it here.
  here.said([OTHER]);
  assert.deepEqual(here.shown()[QUIET], { suppressAtRoom: true });
});

test('unmuting it here ends the mute of the account, and shows at once', async () => {
  const here = open();
  here.change(QUIET, { muted: undefined });
  assert.deepEqual([here.asked, here.shown()], [[QUIET], {}]);
  // The backend still says so for a moment.
  here.said([QUIET]);
  await settle();
  assert.deepEqual(here.shown(), {});
  here.said([]);
  // Muted again elsewhere, it is muted again.
  here.said([QUIET]);
  assert.deepEqual(here.shown(), { [QUIET]: { muted: true } });
});

test('one that could not be unmuted shows as muted again', async () => {
  const here = open();
  here.fail();
  here.change(QUIET, { muted: undefined });
  assert.deepEqual(here.shown(), {});
  await settle();
  assert.deepEqual(here.shown(), { [QUIET]: { muted: true } });
  assert.deepEqual(here.own(), {});
});

test('a mute made here stays here, and ends for good with one press', () => {
  const here = open({}, []);
  here.change(OTHER, { muted: true });
  assert.deepEqual([here.own(), here.asked], [{ [OTHER]: { muted: true } }, []]);
  // Muted by the account as well since: the press ends both.
  here.said([OTHER]);
  here.change(OTHER, { muted: undefined });
  assert.deepEqual([here.own(), here.shown(), here.asked], [{}, {}, [OTHER]]);
});

test('a device that follows the account goes by its own alone', () => {
  const own = { [OTHER]: { muted: true } };
  const here = open(own, [], true);
  assert.equal(here.shown(), here.own());
  here.change(OTHER, { muted: undefined });
  assert.deepEqual([here.shown(), here.asked], [{}, []], 'the sharing tells the account');
});

test('a mute taken back before the backend spoke of it hides no later one', async () => {
  const { said, shown, change } = open({}, []);
  change(QUIET, { muted: true });
  change(QUIET, { muted: undefined });
  await settle();
  assert.equal(shown()[QUIET]?.muted, undefined);
  said([QUIET]);
  assert.equal(shown()[QUIET]?.muted, true);
});
