import assert from 'node:assert/strict';
import test from 'node:test';

// The page, as far as the module looks at it.
const listeners = new Map<string, Set<(evt: unknown) => void>>();
const body = { nodeName: 'BODY', getAttribute: () => null, matches: () => false };
const page = {
  activeElement: body as unknown,
  getElementById: () => null,
  querySelector: () => null,
  body,
};
class FakeElement {
  inert = false;

  isConnected = true;

  nodeName = 'DIV';

  // eslint-disable-next-line class-methods-use-this
  getAttribute = () => null;

  // eslint-disable-next-line class-methods-use-this
  matches = () => false;

  contains = (other: unknown) => other === this;

  focus() {
    page.activeElement = this;
  }

  blur() {
    if (page.activeElement === this) page.activeElement = body;
  }
}
Object.assign(globalThis, {
  document: page,
  HTMLElement: FakeElement,
  window: {
    navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' },
    addEventListener: (type: string, listener: (evt: unknown) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)?.add(listener);
    },
    removeEventListener: (type: string, listener: (evt: unknown) => void) =>
      listeners.get(type)?.delete(listener),
  },
});
const press = (...keys: string[]) =>
  keys.forEach((key) =>
    Array.from(listeners.get('keydown') ?? []).forEach((listener) =>
      listener({
        key,
        getModifierState: () => false,
        preventDefault: () => undefined,
        stopImmediatePropagation: () => undefined,
      })
    )
  );
const later = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 1);
  });

// Imported once the page is there.
test('the room that is left', async (t) => {
  const { chooseRoom, followAddress, onceStaying, showRoom } = await import('./leftRoom');

  const address = (pathname: string, key: string) => ({
    pathname,
    key,
    search: '',
    hash: '',
    state: null,
  });
  const router = {
    basename: '/app/',
    state: {
      location: address('/app/home/!one:x/', 'one'),
      navigation: {} as { location?: ReturnType<typeof address> },
    },
    tell: () => undefined as void,
    subscribe(listener: () => void) {
      router.tell = listener;
      return () => undefined;
    },
  };
  followAddress(router);

  const show = (account: string, roomId: string, locationKey: string) => {
    const element = new FakeElement();
    const got: string[] = [];
    const hide = showRoom({
      account,
      roomId,
      locationKey,
      path: router.state.location.pathname.slice('/app'.length),
      element: element as unknown as HTMLElement,
      isNamedBy: (named) => named === roomId || named === `#alias-of-${roomId}`,
      type: (text) => {
        got.push(text);
        return true;
      },
    });
    return { element, got, hide };
  };

  await t.test('a room is left while the router is on its way to another address', () => {
    const one = show('@me:x', '!one:x', 'one');
    assert.equal(one.element.inert, false);
    router.state.navigation = { location: address('/app/!space:x/!two:x/', 'two') };
    router.tell();
    assert.equal(one.element.inert, true);
    // An address of the room that is open, by its alias and at a message.
    router.state.navigation = {
      location: address('/app/home/%23alias-of-!one:x/$event/', 'three'),
    };
    router.tell();
    assert.equal(one.element.inert, false);
    router.state.navigation = { location: address('/app/home/', 'four') };
    router.tell();
    assert.equal(one.element.inert, true, 'a page that is no room');
    router.state.navigation = {};
    router.tell();
    assert.equal(one.element.inert, false, 'the navigation came to nothing');
    one.hide();
  });

  await t.test(
    'a room drawn for the address there is takes everything, whatever the address says',
    () => {
      const one = show('@me:x', '!other:x', 'one');
      router.tell();
      assert.equal(one.element.inert, false);
      one.hide();
    }
  );

  await t.test('an address without a key of its own after another', () => {
    router.state.location = address('/app/home/!one:x/', 'default');
    const one = show('@me:x', '!one:x', 'default');
    router.state.navigation = { location: address('/app/home/!two:x/', 'default') };
    router.tell();
    assert.equal(one.element.inert, true);
    router.state.navigation = {};
    router.tell();
    assert.equal(one.element.inert, false);
    one.hide();
    router.state.location = address('/app/home/!one:x/', 'one');
  });

  await t.test('a room chosen whose address is looked up', async () => {
    const one = show('@me:x', '!one:x', 'one');
    one.element.focus();
    const known = chooseRoom('@me:x', '!two:x');
    assert.equal(one.element.inert, true);
    assert.equal(page.activeElement, body);
    press('h', 'o', 'x', 'Backspace', 'Enter', 'y', 'Enter');
    router.state.location = address('/app/home/!two:x/', 'two');
    router.tell();
    known();
    one.hide();
    const two = show('@me:x', '!two:x', 'two');
    assert.deepEqual(two.got, ['ho\ny']);
    assert.equal(two.element.inert, false);
    // Until its box has the focus, what is typed next goes there too.
    press('!');
    assert.deepEqual(two.got, ['ho\ny', '!']);
    two.hide();
    await later();
    router.state.location = address('/app/home/!one:x/', 'one');
  });

  await t.test('a choice that comes to nothing gives the room its box back', async () => {
    const one = show('@me:x', '!one:x', 'one');
    one.element.focus();
    const failed = chooseRoom('@other:x');
    assert.equal(one.element.inert, true);
    press('h');
    failed();
    await later();
    assert.equal(one.element.inert, false);
    assert.equal(page.activeElement, one.element);
    assert.deepEqual(one.got, []);
    assert.equal(listeners.get('keydown')?.size, 0);
    // A later choice stands when an earlier one ends.
    const first = chooseRoom('@me:x', '!two:x');
    const second = chooseRoom('@me:x', '!three:x');
    first();
    await later();
    assert.equal(one.element.inert, true);
    second();
    await later();
    assert.equal(one.element.inert, false);
    // The room that is open already is no other room.
    const same = chooseRoom('@me:x', '!one:x');
    assert.equal(one.element.inert, false);
    same();
    one.hide();
  });

  await t.test('what a room does by itself waits until it stays, and goes with it', async () => {
    const one = show('@me:x', '!one:x', 'one');
    const element = one.element as unknown as Element;
    let done = 0;
    const act = () => {
      done += 1;
    };
    onceStaying(element, act);
    assert.equal(done, 1, 'at once in a room that is not left');

    // Another room chosen before the first is found: it is left all the time.
    const first = chooseRoom('@me:x', '!two:x');
    onceStaying(element, act);
    first();
    const second = chooseRoom('@me:x', '!three:x');
    await later();
    await later();
    assert.equal(done, 1);
    second();
    await later();
    await later();
    assert.equal(done, 2, 'once, as it stays after all');
    router.tell();
    await later();
    assert.equal(done, 2);

    // The room goes: nothing is done any more.
    const third = chooseRoom('@me:x', '!two:x');
    const forget = onceStaying(element, act);
    forget();
    one.hide();
    third();
    await later();
    await later();
    assert.equal(done, 2);

    // Its element leaves the page first, and it is forgotten only after that.
    const last = show('@me:x', '!one:x', 'one');
    const fourth = chooseRoom('@me:x', '!two:x');
    const forgetLate = onceStaying(last.element as unknown as Element, act);
    last.element.isConnected = false;
    last.hide();
    fourth();
    await later();
    await later();
    assert.equal(done, 2);
    forgetLate();
  });
});
