// The page of a space ("Browse Rooms"): what it shows of rooms joined and not
// joined, finding, joining, the menus, arranging by hand and by keyboard, and
// what is asked and written for it, in a wide window, on a tablet and a phone.
//
// SPACE_ROOMS_ONLY runs the checks whose name has it, or one of several with
// "|" between them; SPACE_ROOMS_SHOTS is a directory to leave pictures in.
import assert from 'node:assert/strict';
import path from 'node:path';
import { unevenButtons } from './support/unevenButtons.mjs';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { lostNames, pastEdge } from './support/largeLetters.mjs';

const origin = process.env.SPACE_ROOMS_TEST_URL ?? 'http://127.0.0.1:8098';
const browser = await openHarnessBrowser(process.env.SPACE_ROOMS_TEST_BROWSER ?? 'msedge');
const only = process.env.SPACE_ROOMS_ONLY;
const shots = process.env.SPACE_ROOMS_SHOTS;

const VIEWS = {
  wide: { viewport: { width: 1440, height: 900 } },
  tablet: { viewport: { width: 1024, height: 1366 }, hasTouch: true, isMobile: true },
  phone: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
};
/** Playwright's phone in Firefox sends no events of a pointer, which a drag is made of. */
const DRAGGING =
  process.env.SPACE_ROOMS_TEST_BROWSER === 'firefox' ? { isMobile: false } : undefined;
const SPACE = '!nightsky:harbor.example';
const LOCAL = '!local:harbor.example';
const room = (name) => `!${name}:harbor.example`;

/**
 * Opens the page of the space, as `query` says it is; `stored` is what the
 * device has kept, and the rest goes to the browser.
 *
 * @param {string} view
 * @param {string} [query]
 * @param {import('playwright-core').BrowserContextOptions & { stored?: Record<string, unknown>, wait?: boolean }} [options]
 */
const open = async (view, query = '', { stored, wait = true, ...options } = {}) => {
  const context = await browser.newContext({
    ...VIEWS[view],
    colorScheme: 'dark',
    deviceScaleFactor: shots ? 1.5 : 1,
    reducedMotion: 'reduce',
    locale: 'en-US',
    timezoneId: 'UTC',
    ...options,
  });
  const page = await context.newPage();
  if (stored) {
    await page.addInitScript((items) => {
      if (sessionStorage.getItem('stored')) return;
      sessionStorage.setItem('stored', '1');
      Object.entries(items).forEach(([key, value]) =>
        localStorage.setItem(key, JSON.stringify(value))
      );
    }, stored);
  }
  const problems = [];
  page.on('pageerror', (error) => {
    // WebKit reports so what it leaves for its next frame.
    if (error.message !== 'ResizeObserver loop completed with undelivered notifications.')
      problems.push(String(error));
  });
  await page.goto(`${origin}/tests/space-rooms.html?${query}`);
  const main = page.getByTestId('browse-rooms');
  await main.waitFor();
  if (wait) await main.locator('[data-row]').first().waitFor();
  const row = (id, group = SPACE) =>
    main.locator(`[data-group="${group}"] [data-row="${room(id)}"]`);
  return {
    page,
    context,
    main,
    phone: view === 'phone',
    row,
    group: (id) => main.locator(`[data-group="${id}"]`),
    rows: (id = SPACE) =>
      main
        .locator(`[data-group="${id}"] [data-row]`)
        .evaluateAll((all) => all.map((one) => one.dataset.row.slice(1).split(':')[0])),
    calls: (method) =>
      page.evaluate(
        (name) => window.mockBackend.calls().filter((call) => call.method === name),
        method
      ),
    world: (run, arg) => page.evaluate(run, arg),
    done: async () => {
      const unhandled = await page.evaluate(() => window.mockBackend.unhandled());
      await context.close();
      assert.deepEqual(problems, [], 'errors on the page');
      assert.deepEqual(unhandled, [], 'asked the backend for something unknown');
    },
  };
};

const BROKEN = encodeURIComponent('The homeserver could not be reached.');
const broken = (at) => at.main.getByRole('alert').first().waitFor({ timeout: 10_000 });

const checks = [];
/** A check in each of the views named, or in all three. */
const check = (name, run, views = Object.keys(VIEWS)) =>
  views.forEach((view) => checks.push({ name: `${name} (${view})`, view, run }));

const names = (locator) => locator.evaluateAll((all) => all.map((one) => one.textContent.trim()));
const eventually = async (read, wanted, what) => {
  let last;
  for (let tries = 0; tries < 80; tries += 1) {
    last = await read();
    try {
      assert.deepEqual(last, wanted);
      return;
    } catch {
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
    }
  }
  assert.deepEqual(last, wanted, ...(what ? [what] : []));
};
/** The way to arranging in this view: a button, or in the menu. */
const arrange = async ({ main, page, phone }) => {
  if (phone) {
    await main.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('menuitem', { name: 'Arrange rooms' }).click();
  } else await main.getByRole('button', { name: 'Arrange', exact: true }).click();
  // What is above the rooms goes, and the rows take their places, before a
  // pointer aims at one.
  await main.locator('[data-grip]').first().waitFor();
  await main.evaluate(async () => {
    for (let frames = 0; frames < 3; frames += 1) await new Promise(requestAnimationFrame);
  });
};
const done = ({ main }) => main.getByRole('button', { name: 'Done' }).filter({ visible: true });
/** What the menu of a room or a space offers. */
const menuOf = async ({ main, page }, name) => {
  await main.getByRole('button', { name: `Options for ${name}`, exact: true }).click();
  await page.getByRole('menu').waitFor();
  // The right to invite is known a moment later.
  await page.waitForTimeout(100);
  return names(page.getByRole('menuitem'));
};
const choose = async (at, name, item) => {
  await menuOf(at, name);
  await at.page.getByRole('menuitem', { name: item }).click();
  await at.page.getByRole('menu').waitFor({ state: 'detached' });
};
const TOP_ROOMS = [
  'welcome',
  'news',
  'general',
  'astro',
  'trips',
  'gear',
  'editing',
  'talk',
  'committee',
  'telescope',
  'radio',
];

check('the page says what the space is and lists its rooms, joined or not', async (view) => {
  const at = await open(view);
  const { main, row, rows, group } = at;
  await main.getByRole('heading', { level: 1, name: 'Browse Rooms' }).waitFor();
  await main.getByRole('heading', { level: 2, name: 'Night Sky' }).waitFor();
  await main.getByText('Anyone can join').waitFor();
  assert.deepEqual(await rows(), TOP_ROOMS);
  assert.deepEqual(await rows(LOCAL), ['harbor', 'north']);
  await group(SPACE).getByRole('heading', { name: 'Rooms 11' }).waitFor();
  await group(LOCAL).getByRole('heading', { name: 'Local groups 2' }).waitFor();
  await eventually(() => row('astro').locator('[data-testid="unread-badge"]').innerText(), '2');
  assert.equal(await row('news').locator('[data-testid="unread-badge"]').innerText(), '');
  await row('talk').getByText('3 talking').waitFor();
  await row('gear').getByText('Suggested').waitFor();
  await row('committee').getByText('Invite only').waitFor();
  assert.equal(await row('committee').getByRole('button').count(), 0);
  // A space not joined: a heading with what is known of it, and a way in.
  const steps = group('!steps:harbor.example');
  await steps.getByRole('heading', { name: 'First steps' }).waitFor();
  await steps.getByText('Suggested').waitFor();
  await steps.getByText('no silly questions').waitFor();
  await steps.getByRole('button', { name: 'Join: First steps' }).waitFor();
  // Nothing there names an internal address, or a room nobody can see.
  const text = await main.innerText();
  assert.ok(!text.includes('!') && !text.includes('cannot see'), text);
  await at.done();
});

check(
  'one request for each space the account is in, and none again on coming back',
  async (view) => {
    const at = await open(view);
    const asked = async () =>
      (await at.calls('raw.request')).map(({ params }) => decodeURIComponent(params.path));
    const wanted = [SPACE, LOCAL].map((id) => `/_matrix/client/v1/rooms/${id}/hierarchy`);
    await eventually(async () => (await asked()).sort(), [...wanted].sort());
    await at.row('general').getByRole('button', { name: 'General', exact: true }).click();
    await at.page.getByTestId('room').waitFor();
    await at.page.goBack();
    await at.main.waitFor();
    assert.deepEqual(await at.rows(), TOP_ROOMS, 'all there at once');
    await at.page.waitForTimeout(300);
    assert.equal((await asked()).length, 2);
    assert.deepEqual((await at.calls('room.setState')).length, 0);
    await at.done();
  }
);

check('a press anywhere on a joined room opens it; Back leads to the same place', async (view) => {
  const at = await open(view, 'more=60');
  const scroller = at.main.locator('[data-page-scroll]');
  await at.row('talk').scrollIntoViewIfNeeded();
  const before = await scroller.evaluate((one) => {
    one.scrollTop = 400;
    return one.scrollTop;
  });
  const box = await at.row('talk').boundingBox();
  await at.page.mouse.click(box.x + box.width / 2, box.y + box.height - 6);
  await at.page.getByTestId('room').waitFor();
  assert.match(await at.page.evaluate(() => decodeURIComponent(location.hash)), /!talk/);
  await at.page.goBack();
  await at.main.waitFor();
  await eventually(() => scroller.evaluate((one) => one.scrollTop), before);
  await at.done();
});

check(
  'a press on a room not joined does nothing; Join goes in and stays on the page',
  async (view) => {
    const at = await open(view);
    await at.row('gear').getByText('Gear', { exact: true }).click();
    await at.page.waitForTimeout(100);
    assert.equal(await at.page.getByTestId('room').count(), 0);
    assert.equal((await at.calls('room.join')).length, 0);
    await at.row('gear').getByRole('button', { name: 'Join: Gear' }).click();
    await eventually(() => at.row('gear').getAttribute('data-standing'), 'joined');
    const [{ params }] = await at.calls('room.join');
    assert.deepEqual(params, { idOrAlias: room('gear'), via: ['harbor.example'] });
    assert.deepEqual(await at.rows(), TOP_ROOMS, 'it stays in its place');
    assert.equal((await at.calls('raw.request')).length, 2, 'a join asks for nothing');
    await at.done();
  }
);

check(
  'with letters twice as large every room and group still has its name',
  async (view) => {
    const at = await open(view);
    const names = 'h1, [data-heading] h2 span > span, [data-row] [class*=RowName]';
    assert.deepEqual(await lostNames(at.main, names), []);
    assert.deepEqual(await pastEdge(at.main, 'input, button, h2'), []);
    // Still large enough for a finger.
    const buttons = at.main.locator('header button');
    const widths = await buttons.evaluateAll((all) => all.map((one) => one.offsetWidth));
    assert.ok(widths.length >= 3 && Math.min(...widths) >= 44, widths.join(' '));
    // On a narrow phone too, beside a count of what is unread.
    await at.page.setViewportSize({ width: 360, height: 800 });
    assert.deepEqual(await lostNames(at.main, names), []);
    assert.deepEqual(await pastEdge(at.main, 'input, button, h2'), []);
    await at.done();

    const arranging = await open(view, 'admin=1');
    await arrange(arranging);
    assert.deepEqual(await lostNames(arranging.main, names), []);
    assert.deepEqual(await pastEdge(arranging.main, 'button, h2'), []);
    await arranging.done();
  },
  ['phone']
);

check('the keyboard stays at a room or a group it joined', async (view) => {
  const at = await open(view);
  const focused = () => at.page.evaluate(() => document.activeElement?.innerText);
  await at.row('gear').getByRole('button', { name: 'Join: Gear' }).press('Enter');
  await eventually(() => at.row('gear').getAttribute('data-standing'), 'joined');
  await eventually(focused, 'Gear');
  const steps = at.group('!steps:harbor.example');
  const join = steps.getByRole('button', { name: 'Join: First steps' });
  await join.press('Enter');
  await join.waitFor({ state: 'detached' });
  await at.page.waitForTimeout(100);
  assert.equal(await steps.evaluate((one) => one.contains(document.activeElement)), true);
  await at.done();
});

check('a join that fails says why beside the button, which becomes Try again', async (view) => {
  const at = await open(view);
  await at.world(() => {
    window.spacePage.world.failing.join = 'You are banned from this room.';
  });
  await at.row('gear').getByRole('button', { name: 'Join: Gear' }).click();
  await at.row('gear').getByRole('alert').getByText('You are banned from this room.').waitFor();
  await at.world(() => {
    delete window.spacePage.world.failing.join;
  });
  await at.row('gear').getByRole('button', { name: 'Try again: Gear' }).click();
  await eventually(() => at.row('gear').getAttribute('data-standing'), 'joined');
  assert.equal(await at.row('gear').getByRole('alert').count(), 0);
  await at.done();
});

check(
  'finding by name and topic, only what is not joined, and folded groups meanwhile',
  async (view) => {
    const at = await open(view);
    const { main, page, rows, phone } = at;
    const field = main.getByPlaceholder('Find a room in Night Sky');
    const fold = (name) => main.getByRole('heading', { name }).getByRole('button');
    await fold(/^Local groups/).click();
    assert.deepEqual(await rows(LOCAL), []);
    await field.fill('PIER');
    await eventually(() => rows(LOCAL), ['harbor']);
    assert.deepEqual(await rows(), [], 'the first heading stays, for the filter');
    await main.getByRole('heading', { name: /^Rooms/ }).waitFor();
    await field.press('Escape');
    assert.equal(await field.inputValue(), '');
    await eventually(() => rows(LOCAL), [], 'folded again');
    await field.fill('nothing like this');
    await main.getByText('No rooms found').waitFor();
    await main.getByRole('button', { name: 'Clear the search' }).click();
    const filter = main
      .getByRole(phone ? 'button' : 'radio', { name: 'Not joined 7' })
      .filter({ visible: true });
    await filter.click();
    await eventually(rows, ['gear', 'editing', 'committee', 'telescope', 'radio']);
    assert.deepEqual(await rows(LOCAL), ['north']);
    if (phone) assert.equal(await filter.getAttribute('aria-pressed'), 'true');
    // What is joined leaves; once all is, the filter stays while it is on.
    await at.world(() => {
      const { world } = window.spacePage;
      [...world.rooms.keys()].forEach((id) => world.change(id, { membership: 'joined' }));
    });
    await main.getByText('You are in every room here').waitFor();
    await main
      .getByRole(phone ? 'button' : 'radio', { name: phone ? 'Not joined 0' : 'All' })
      .filter({ visible: true })
      .click();
    await eventually(async () => (await rows()).length, 12);
    await page.reload();
    await main.waitFor();
    assert.deepEqual(await rows(LOCAL), [], 'folded on this device');
    await at.done();
  }
);

check('few rooms have no field; no rooms offer to make one, to those who may', async (view) => {
  const few = await open(view, 'few=1');
  assert.equal(await few.main.getByPlaceholder(/Find a room/).count(), 0);
  await few.done();
  const member = await open(view, 'empty=1', { wait: false });
  await member.main.getByText('No rooms yet').waitFor();
  assert.equal(await member.main.getByRole('button', { name: 'Create a room' }).count(), 0);
  assert.equal((await member.calls('raw.request')).length, 0, 'nothing to ask about');
  await member.done();
  const admin = await open(view, 'empty=1&admin=1', { wait: false });
  await admin.main.getByRole('button', { name: 'Create a room' }).click();
  assert.deepEqual(await admin.world(() => window.spacePage.asked.create), {
    kind: 'room',
    spaceId: SPACE,
  });
  await admin.done();
});

check(
  'while the homeserver answers, joined rooms are there and gray rows after them',
  async (view) => {
    const at = await open(view, 'listing=hold');
    const { main, rows, group } = at;
    assert.deepEqual(await rows(), ['welcome', 'news', 'general', 'astro', 'trips', 'talk']);
    assert.equal(await group(SPACE).locator('[data-waiting]').count(), 1);
    assert.equal(await group(SPACE).locator('[data-room-count]').count(), 0);
    assert.equal(await main.getByText(/^Not joined/).count(), 0);
    await group(SPACE).evaluate((one) => {
      globalThis.firstRow = one.querySelector('[data-row]');
    });
    await at.world(() => window.spacePage.world.release());
    await eventually(rows, TOP_ROOMS);
    assert.equal(await main.locator('[data-waiting]').count(), 0);
    assert.ok(
      await at.page.evaluate(() => globalThis.firstRow.isConnected),
      'no row was drawn anew'
    );
    await at.done();
  }
);

check(
  'a homeserver that cannot be reached: the own rooms stay, with why and Try again',
  async (view) => {
    const at = await open(view, `listing=${BROKEN}`);
    const { main, rows, group } = at;
    await broken(at);
    const words = await group(SPACE).getByRole('alert').innerText();
    assert.match(words, /could not be loaded\. The homeserver could not be reached\./);
    assert.deepEqual(await rows(), ['welcome', 'news', 'general', 'astro', 'trips', 'talk']);
    assert.ok(!(await main.innerText()).includes('!'));
    // At once: a while later it is asked again by itself, and the button is gone.
    await group(SPACE)
      .getByRole('button', { name: 'Try again' })
      .evaluate((button) => {
        window.spacePage.world.listing = 'answer';
        button.click();
      });
    await eventually(rows, TOP_ROOMS);
    await eventually(() => main.getByRole('alert').count(), 0);
    await at.done();
  }
);

check('leaving a space one can only be invited to says so', async (view) => {
  const at = await open(view, 'rule=invite');
  await at.main.getByRole('button', { name: 'More options' }).click();
  await at.page.getByRole('menuitem', { name: 'Leave space' }).click();
  await at.page.getByRole('heading', { name: 'Leave Night Sky?' }).waitFor();
  await at.page.getByText('You need a new invitation to come back.', { exact: true }).waitFor();
  await at.page.getByRole('button', { name: 'Cancel' }).click();
  await at.page.getByTestId('leave-prompt').waitFor({ state: 'detached' });
  assert.equal((await at.calls('room.leave')).length, 0);
  await at.done();
});

check('a room added by someone else loads and shows; one taken out leaves', async (view) => {
  const at = await open(view, 'admin=1');
  await eventually(at.rows, [...TOP_ROOMS, 'gone']);
  await at.world(() => {
    window.spacePage.world.listing = 'hold';
    window.spacePage.world.add('!nightsky:harbor.example', 'brandnew', 'Brand new');
  });
  await at.group(SPACE).locator('[data-waiting]').waitFor();
  assert.equal(await at.main.getByText('A room you cannot see').count(), 1, 'the other one alone');
  await at.world(() => window.spacePage.world.release());
  await eventually(at.rows, [...TOP_ROOMS, 'gone', 'brandnew']);
  await at.world(() =>
    window.spacePage.world.setState(
      '!nightsky:harbor.example',
      'm.space.child',
      '!brandnew:harbor.example',
      {}
    )
  );
  await eventually(at.rows, [...TOP_ROOMS, 'gone']);
  await at.done();
});

check('the menus offer what the account may do, and nothing else', async (view) => {
  const member = await open(view);
  assert.deepEqual(await menuOf(member, 'General'), [
    'Invite people',
    'Room settings',
    'Leave room',
  ]);
  await member.page.getByRole('menuitem', { name: 'Room settings' }).click();
  await eventually(
    () =>
      member.page.evaluate(() =>
        new URLSearchParams(window.location.hash.split('?')[1]).get('settingsRoom')
      ),
    room('general')
  );
  assert.deepEqual(await menuOf(member, 'Local groups'), [
    'Remove from sidebar',
    'Invite people',
    'Space settings',
    'Leave space',
  ]);
  assert.equal(await member.main.getByRole('button', { name: 'Options for Gear' }).count(), 0);
  assert.equal(await member.main.getByRole('button', { name: /^Add to/ }).count(), 0);
  await member.done();

  const closed = await open(view, 'rule=invite');
  assert.equal(await closed.main.getByRole('button', { name: 'Invite people' }).count(), 0);
  await closed.main.getByText('By invitation only').waitFor();
  await closed.done();

  const admin = await open(view, 'admin=1');
  assert.deepEqual(await menuOf(admin, 'General'), [
    'Invite people',
    'Room settings',
    'Make suggested',
    'Remove from Night Sky',
    'Leave room',
  ]);
  await admin.page.keyboard.press('Escape');
  assert.deepEqual(await menuOf(admin, 'Gear'), ['Not suggested', 'Remove from Night Sky']);
  await admin.page.keyboard.press('Escape');
  assert.deepEqual(await menuOf(admin, 'A room you cannot see'), [
    'Make suggested',
    'Remove from Night Sky',
  ]);
  await admin.page.keyboard.press('Escape');
  await admin.main.getByRole('button', { name: 'Add to Local groups' }).click();
  assert.deepEqual(await names(admin.page.getByRole('menuitem')), [
    'New room',
    'Existing room',
    'New space',
    'Existing space',
  ]);
  await admin.page.getByRole('menuitem', { name: 'New space' }).click();
  assert.deepEqual(await admin.world(() => window.spacePage.asked.create), {
    kind: 'space',
    spaceId: LOCAL,
  });
  await admin.done();
});

check('suggesting and removing change their own part of what the homeserver has', async (view) => {
  const at = await open(view, 'admin=1');
  const child = (id) =>
    at.world(
      (key) =>
        window.spacePage.world.stateOf('!nightsky:harbor.example', 'm.space.child', key) ?? null,
      room(id)
    );
  const before = await child('general');
  await choose(at, 'General', 'Make suggested');
  await at.row('general').getByText('Suggested').waitFor();
  assert.deepEqual(await child('general'), { ...before, suggested: true });
  assert.equal(before.note, 'kept');
  await choose(at, 'General', 'Remove from Night Sky');
  await eventually(at.rows, [...TOP_ROOMS.filter((id) => id !== 'general'), 'gone']);
  assert.deepEqual(await child('general'), {});
  await at.world(() => {
    window.spacePage.world.failing['m.space.child'] = 'You may not do that.';
  });
  await choose(at, 'Gear', 'Remove from Night Sky');
  await at.row('gear').getByRole('alert').getByText('You may not do that.').waitFor();
  await at.done();
});

check(
  'a space goes out of the sidebar and into it, and the rest of the list is kept',
  async (view) => {
    const at = await open(view);
    const kept = () => at.world(() => window.spacePage.world.kept('in.cinny.spaces'));
    await choose(at, 'Local groups', 'Remove from sidebar');
    await eventually(kept, { sidebar: [SPACE], later: { kept: true } });
    await choose(at, 'Local groups', 'Add to sidebar');
    await eventually(kept, { sidebar: [SPACE, LOCAL], later: { kept: true } });
    await at.done();
  }
);

check('a sidebar that could not be changed is said, and stays as it was', async (view) => {
  const at = await open(view);
  const kept = () => at.world(() => window.spacePage.world.kept('in.cinny.spaces'));
  const before = await kept();
  await at.world(() => {
    window.spacePage.world.failing['in.cinny.spaces'] = 'Not now.';
  });
  await choose(at, 'Local groups', 'Remove from sidebar');
  await at.main.getByRole('alert').getByText('The sidebar could not be changed.').waitFor();
  assert.deepEqual(await kept(), before);
  await at.world(() => {
    delete window.spacePage.world.failing['in.cinny.spaces'];
  });
  await choose(at, 'Local groups', 'Remove from sidebar');
  await at.main.getByRole('alert').waitFor({ state: 'detached' });
  await eventually(kept, { ...before, sidebar: [SPACE] });
  await at.done();
});

check(
  'the field to find a room is high enough for a finger',
  async (view) => {
    const at = await open(view);
    const field = at.main.getByPlaceholder(/^Find a room/).locator('..');
    assert.ok((await field.boundingBox()).height >= 44);
    await at.done();
  },
  ['tablet', 'phone']
);

check('leaving asks first', async (view) => {
  const at = await open(view);
  await choose(at, 'General', 'Leave room');
  const leave = at.page.getByRole('button', { name: 'Leave', exact: true });
  await leave.waitFor();
  await at.page.getByRole('heading', { name: 'Leave General?' }).waitFor();
  assert.equal(await at.page.getByText('You need a new invitation').count(), 0);
  assert.deepEqual(await unevenButtons(at.page), []);
  if (view === 'wide') {
    // Neither button has the focus, and it goes back to the menu's button.
    const focused = () => at.page.evaluate(() => document.activeElement?.getAttribute('role'));
    assert.equal(await focused(), 'dialog');
    await at.page.keyboard.press('Escape');
    await leave.waitFor({ state: 'detached' });
    const label = () => at.page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
    await eventually(label, 'Options for General');
    await choose(at, 'General', 'Leave room');
  }
  await at.world(() => {
    window.spacePage.world.failing.leave = 'Not now.';
  });
  await leave.click();
  await at.page.getByRole('status').getByText('Not now.').waitFor();
  await at.world(() => {
    delete window.spacePage.world.failing.leave;
  });
  await leave.click();
  await eventually(() => at.row('general').getAttribute('data-standing'), 'open');
  await at.row('general').getByRole('button', { name: 'Join: General' }).waitFor();
  await at.done();
});

check('members open from their number, and beside the page in a wide window', async (view) => {
  const at = await open(view);
  await at.main.getByRole('button', { name: '212 members' }).click();
  await at.page.getByText('Tomas Rey').waitFor();
  if (view === 'wide') {
    await at.main.getByRole('button', { name: 'Members', exact: true }).click();
    await at.page.getByText('Tomas Rey').waitFor({ state: 'detached' });
  }
  await at.done();
});

check(
  'the list of members stays from one space to the next',
  async (view) => {
    const at = await open(view, '', { stored: { settings: { isPeopleDrawer: true } } });
    const drawer = at.page.getByTestId('members-drawer');
    await drawer.waitFor();
    await drawer.evaluate((one) => one.setAttribute('data-kept', 'true'));
    await at.page.evaluate((space) => {
      window.location.hash = `#/${encodeURIComponent(space)}/lobby/`;
    }, LOCAL);
    await at.main.getByRole('heading', { name: 'Local groups' }).first().waitFor();
    assert.equal(await drawer.getAttribute('data-kept'), 'true');
    await at.done();
  },
  ['wide']
);

check('a long topic opens where it stands', async (view) => {
  const at = await open(view);
  const row = at.row('editing');
  const more = row.getByRole('button', { name: 'more of the topic of Editing' });
  await more.click();
  await row.getByRole('link', { name: 'https://sky.example/guide' }).waitFor();
  await row.getByRole('button', { name: 'less of the topic of Editing' }).click();
  await more.waitFor();
  assert.equal(await row.getByRole('link').count(), 0);
  assert.equal(await at.row('welcome').getByRole('button', { name: /^more/ }).count(), 0);
  await at.done();
});

check(
  'the arrows move a room, over the end of its group into the next, and keep the focus',
  async (view) => {
    const at = await open(view, 'admin=1');
    const { page, main, rows } = at;
    await main.getByPlaceholder(/Find a room/).fill('gear');
    await arrange(at);
    assert.equal(await main.getByPlaceholder(/Find a room/).count(), 0);
    assert.deepEqual(await rows(), [...TOP_ROOMS, 'gone'], 'the search is emptied');
    assert.equal(
      await at
        .row('welcome')
        .getByRole('button', { name: /Join|Options|Welcome$/ })
        .count(),
      0
    );
    const arrow = (name, way) =>
      main.getByRole('button', { name: `Move ${name} ${way}`, exact: true });
    assert.equal(await arrow('Welcome', 'up').getAttribute('aria-disabled'), 'true');
    await arrow('Welcome', 'down').focus();
    await page.keyboard.press('Enter');
    await eventually(async () => (await rows()).slice(0, 3), ['news', 'welcome', 'general']);
    assert.equal(
      await page.evaluate(() => document.activeElement.getAttribute('aria-label')),
      'Move Welcome down'
    );
    await page.keyboard.press('Enter');
    await eventually(async () => (await rows()).slice(0, 3), ['news', 'general', 'welcome']);
    await main
      .getByRole('status')
      .getByText('Welcome: 3 of 12 in Rooms')
      .waitFor({ state: 'attached' });
    // Harbor Town, the first in its group, goes up into the one above.
    await arrow('Harbor Town', 'up').click();
    await eventually(async () => (await rows()).slice(-1), ['harbor']);
    await done(at).click();
    await done(at).waitFor({ state: 'detached' });
    const world = await at.world(
      (ids) => ids.map(([space, id]) => window.spacePage.world.stateOf(space, 'm.space.child', id)),
      [
        [SPACE, room('harbor')],
        [LOCAL, room('harbor')],
        [SPACE, room('welcome')],
      ]
    );
    assert.deepEqual(world[0].via, ['harbor.example']);
    assert.deepEqual(world[1], {}, 'taken out of the space it came from');
    assert.equal(world[2].suggested, true, 'the rest of its link is kept');
    assert.equal((await rows()).slice(-1)[0], 'harbor');
    // Nothing else than the links was written.
    const written = (await at.calls('room.setState')).map(({ params }) => params.type);
    assert.deepEqual([...new Set(written)], ['m.space.child']);
    await at.done();
  }
);

check('a room of the members of its space takes along who may join it', async (view) => {
  const at = await open(view, 'admin=1');
  await at.world(() => {
    const { world } = window.spacePage;
    world.setState('!astro:harbor.example', 'm.room.power_levels', '', {
      users: { '@mika:harbor.example': 100 },
    });
    // Last in its group, where the next step leads out of it.
    world.setState('!nightsky:harbor.example', 'm.space.child', '!astro:harbor.example', {
      via: ['harbor.example'],
      order: '~~',
    });
    world.setState('!nightsky:harbor.example', 'm.space.child', '!general:harbor.example', {
      via: ['harbor.example'],
      order: '~~~',
    });
  });
  await arrange(at);
  const down = (name) => at.main.getByRole('button', { name: `Move ${name} down`, exact: true });
  // General may not be opened to another space by Mika: it stays in this one.
  await eventually(() => down('General').getAttribute('aria-disabled'), 'true');
  await down('Astrophotography').click();
  await eventually(async () => (await at.rows()).slice(-2), ['general', 'astro']);
  await eventually(() => down('Astrophotography').getAttribute('aria-disabled'), 'false');
  await down('Astrophotography').click();
  await eventually(() => at.rows(LOCAL), ['astro', 'harbor', 'north']);
  await done(at).click();
  await done(at).waitFor({ state: 'detached' });
  const rule = await at.world(() =>
    window.spacePage.world.stateOf('!astro:harbor.example', 'm.room.join_rules', '')
  );
  assert.deepEqual(rule.allow, [{ type: 'm.room_membership', room_id: LOCAL }]);
  await at.done();
});

check('dragging by the grip, also into another group; Escape gives it up', async (view) => {
  const at = await open(
    view,
    'admin=1',
    view === 'phone' ? { viewport: { width: 390, height: 1500 }, ...DRAGGING } : DRAGGING
  );
  const { page, rows } = at;
  await arrange(at);
  const drag = async (from, to, { edge = 'top', release = true } = {}) => {
    const grip = await from.locator('[data-grip]').boundingBox();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + 4, grip.y + 30, { steps: 3 });
    const aim = await to.boundingBox();
    await page.mouse.move(grip.x + 4, edge === 'top' ? aim.y + 6 : aim.y + aim.height - 6, {
      steps: 6,
    });
    await page.waitForTimeout(80);
    if (release) await page.mouse.up();
  };
  await drag(at.row('trips'), at.row('welcome'));
  await eventually(async () => (await rows()).slice(0, 3), ['trips', 'welcome', 'news']);
  await drag(at.row('news'), at.row('trips'), { release: false });
  assert.equal(await at.main.locator('[data-drop-line]').isVisible(), true);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert.deepEqual((await rows()).slice(0, 3), ['trips', 'welcome', 'news']);
  await done(at).click();
  await done(at).waitFor({ state: 'detached' });
  assert.deepEqual((await rows()).slice(0, 3), ['trips', 'welcome', 'news']);
  assert.equal((await at.calls('room.setState')).length, 1, 'only the room that moved is written');
  await at.done();
});

check(
  'what is dragged far out of sight can be let go beside the page, and goes back',
  async (view) => {
    const at = await open(view, 'admin=1&more=80', DRAGGING);
    const { page, rows } = at;
    await arrange(at);
    const before = await rows();
    const from = at.row('trips');
    const grip = await from.locator('[data-grip]').boundingBox();
    const area = await at.main.locator('[data-page-scroll]').boundingBox();
    const x = grip.x + grip.width / 2;
    const line = at.main.locator('[data-drop-line]');
    const held = at.main.locator('[data-dragged="true"]');
    /** Picks the room up and holds it at the lower edge until its place is long gone. */
    const carry = async () => {
      await page.mouse.move(x, grip.y + grip.height / 2);
      await page.mouse.down();
      await page.mouse.move(x, area.y + area.height - 8, { steps: 6 });
      await page.waitForFunction(
        (far) => document.querySelector('[data-page-scroll]').scrollTop > far,
        2 * area.height
      );
      assert.equal(await held.count(), 1, 'its row is still there, and held');
      assert.equal(await line.isVisible(), true);
    };
    const backAsItWas = async (what) => {
      await held.waitFor({ state: 'detached' });
      assert.equal(await line.isVisible(), false, what);
      assert.deepEqual(await rows(), before, what);
      assert.deepEqual(await at.calls('room.setState'), [], `${what}: nothing is written`);
      // The next press must find the page where it was scrolled to.
      await at.main.locator('[data-page-scroll]').evaluate(async (one) => {
        one.scrollTop = 0;
        for (let frames = 0; frames < 3; frames += 1) await new Promise(requestAnimationFrame);
      });
    };

    await carry();
    await page.mouse.move(x, area.y - 20);
    await line.waitFor({ state: 'hidden' });
    await page.mouse.up();
    await backAsItWas('let go beside the page');

    await carry();
    await page.keyboard.press('Escape');
    // At once, while the button is still down.
    await backAsItWas('Escape');
    await page.mouse.up();

    // Let go over a place, it goes there without another movement.
    await carry();
    await page.mouse.up();
    await eventually(async () => (await at.calls('room.setState')).length > 0, true, 'written');
    assert.ok((await rows()).indexOf('trips') > before.indexOf('trips') + 20);
    await at.done();
  }
);

check('a group moves among the groups', async (view) => {
  const at = await open(view, 'admin=1');
  await arrange(at);
  const order = () =>
    at.main.locator('[data-group]').evaluateAll((all) => all.map((one) => one.dataset.group));
  await at.main.getByRole('button', { name: 'Move Local groups down', exact: true }).click();
  await eventually(order, [SPACE, '!steps:harbor.example', LOCAL]);
  assert.equal(
    await at.main
      .getByRole('button', { name: 'Move First steps up', exact: true })
      .getAttribute('aria-disabled'),
    'true'
  );
  await done(at).click();
  await done(at).waitFor({ state: 'detached' });
  assert.deepEqual(await order(), [SPACE, '!steps:harbor.example', LOCAL]);
  await at.done();
});

check(
  'Done waits for what is not saved; a move that fails goes back and says why',
  async (view) => {
    const at = await open(view, 'admin=1');
    await arrange(at);
    await at.world(() => {
      window.spacePage.world.holdWrites = true;
    });
    const down = at.main.getByRole('button', { name: 'Move Welcome down', exact: true });
    await down.click();
    await eventually(async () => (await at.rows()).slice(0, 2), ['news', 'welcome']);
    await eventually(async () => (await at.calls('room.setState')).length, 1);
    await done(at).click();
    await at.page.waitForTimeout(150);
    assert.equal(await done(at).getAttribute('aria-busy'), 'true');
    await at.world(() => {
      const { world } = window.spacePage;
      world.failing['m.space.child'] = 'The homeserver said no.';
      world.releaseWrites();
    });
    await at.main.locator('[data-move-problem]').getByText('The homeserver said no.').waitFor();
    await eventually(async () => (await at.rows()).slice(0, 2), ['welcome', 'news']);
    await done(at).click();
    await done(at).waitFor({ state: 'detached' });
    await at.done();
  }
);

check('the keyboard goes on where Arrange, Done or the list of members was', async (view) => {
  const at = await open(view, 'admin=1');
  const { main, page, phone } = at;
  const focused = () =>
    page.evaluate(() => {
      const { activeElement } = document;
      return activeElement?.getAttribute('aria-label') ?? activeElement?.innerText;
    });
  // In a menu the three dots have the focus, and keep it.
  const way = phone
    ? main.getByRole('button', { name: 'More options' })
    : main.getByRole('button', { name: 'Arrange', exact: true });
  await way.focus();
  await page.keyboard.press('Enter');
  if (phone) await page.getByRole('menuitem', { name: 'Arrange rooms' }).press('Enter');
  await done(at).waitFor();
  assert.equal(await focused(), phone ? 'More options' : 'Done');
  await done(at).press('Enter');
  await done(at).waitFor({ state: 'detached' });
  assert.equal(await focused(), phone ? 'More options' : 'Arrange');

  // A move that is refused takes the row back, and its arrow with it.
  await arrange(at);
  await at.world(() => {
    window.spacePage.world.failing['m.space.child'] = 'The homeserver said no.';
  });
  const up = main.getByRole('button', { name: 'Move Harbor Town up', exact: true });
  await up.focus();
  await page.keyboard.press('Enter');
  await main.locator('[data-move-problem]').waitFor();
  await eventually(() => at.rows(LOCAL), ['harbor', 'north']);
  await eventually(focused, 'Move Harbor Town up');

  const close = page.getByRole('button', { name: 'Close members' });
  if (view === 'wide') {
    await close.press('Enter');
    await close.waitFor({ state: 'detached' });
    assert.equal(await focused(), 'Members');
  }
  await at.done();
});

check('an arrow does not take the focus back from whoever went on', async (view) => {
  const at = await open(view, 'admin=1');
  await arrange(at);
  const down = at.main.getByRole('button', { name: 'Move Harbor Town down', exact: true });
  const up = at.main.getByRole('button', { name: 'Move Harbor Town up', exact: true });
  const arrow = (await down.isEnabled()) ? down : up;
  await arrow.focus();
  await at.page.keyboard.press('Enter');
  await at.page.waitForTimeout(200);
  const onArrow = () =>
    at.page.evaluate(() => document.activeElement?.hasAttribute('data-arrow') ?? false);
  assert.equal(await onArrow(), true);
  // Beside every control: nothing has the focus then.
  await at.main.getByRole('heading', { level: 1 }).click();
  assert.equal(await onArrow(), false);
  await at.world(() =>
    window.spacePage.world.change('!general:harbor.example', { name: 'Everyday' })
  );
  await at.row('general').getByText('Everyday', { exact: true }).waitFor();
  await at.page.waitForTimeout(100);
  assert.equal(await onArrow(), false, 'after news about the space');
  await at.done();
});

check(
  'with letters a little larger the rooms one arranges still have their names',
  async (view) => {
    for (const [width, percent] of [
      [390, 125],
      [390, 135],
      [412, 135],
      [412, 150],
    ]) {
      const at = await open(view, 'admin=1');
      await at.page.setViewportSize({ width, height: 892 });
      await arrange(at);
      const names = '[data-heading] h2 span > span, [data-row] [class*=RowName]';
      const lost = await lostNames(at.main, names, percent);
      assert.deepEqual(lost, [], `${width} px, ${percent}%`);
      assert.deepEqual(await pastEdge(at.main, 'button, h2'), []);
      await at.done();
    }
  },
  ['phone']
);

check('the way to arranging and adding is only for those who may', async (view) => {
  const at = await open(view);
  assert.equal(await at.main.getByRole('button', { name: 'Arrange' }).count(), 0);
  await at.main.getByRole('button', { name: 'More options' }).click();
  assert.deepEqual(await names(at.page.getByRole('menuitem')), ['Space settings', 'Leave space']);
  await at.done();
});

check(
  'new messages elsewhere draw no row anew, and a renamed room changes in place',
  async (view) => {
    const at = await open(view);
    await at.main.evaluate((one) => {
      globalThis.keptRows = [...one.querySelectorAll('[data-row]')];
    });
    await at.world(() =>
      window.spacePage.world.change('!general:harbor.example', { name: 'Everyday' })
    );
    await at.row('general').getByRole('button', { name: 'Everyday', exact: true }).waitFor();
    assert.ok(await at.page.evaluate(() => globalThis.keptRows.every((one) => one.isConnected)));
    await at.done();
  }
);

check('with one account the page does not say whose it is', async (view) => {
  const several = await open(view);
  await several.main.getByText('Mika Arai').first().waitFor({ state: 'attached' });
  if (view === 'phone') {
    // The picture alone, with no room beside it.
    const { width } = await several.main.getByTestId('page-account').boundingBox();
    assert.equal(width, 30);
  }
  await several.done();
  const one = await open(view, 'accounts=1');
  assert.equal(await one.main.getByText('Mika Arai').count(), 0);
  await one.done();
});

/** Controls whose area for a finger is smaller than 44 px either way. */
const smallTargets = (main) =>
  main.locator('button:visible, [data-grip]').evaluateAll((all) =>
    all
      .map((one) => {
        // A row's name takes the whole row with it.
        const whole = getComputedStyle(one, '::after').position === 'absolute';
        const box = ((whole && one.closest('[data-row]')) || one).getBoundingClientRect();
        const around = getComputedStyle(one, '::before');
        const grow = (side) =>
          around.content !== 'none' && around.position === 'absolute'
            ? Math.max(0, -parseFloat(around[side]) || 0)
            : 0;
        return {
          name: one.getAttribute('aria-label') ?? one.textContent,
          width: box.width + grow('left') + grow('right'),
          height: box.height + grow('top') + grow('bottom'),
        };
      })
      .filter(({ width, height }) => width < 40 || height < 40)
  );
check('nothing sticks out, every control has a name and its size', async (view) => {
  for (const query of ['admin=1', 'admin=1&arrange']) {
    const at = await open(view, query);
    if (query.includes('arrange')) await arrange(at);
    const nameless = (await at.main.ariaSnapshot())
      .split('\n')
      .filter((line) => /^\s*- (button|radio|textbox|link)\b/.test(line))
      .filter((line) => !/^\s*- \w+\s+["/]/.test(line));
    assert.deepEqual(nameless, []);
    const wider = await at.page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert.equal(wider, 0);
    assert.deepEqual(await unevenButtons(at.page), []);
    if (view !== 'wide') assert.deepEqual(await smallTargets(at.main), []);
    await at.done();
  }
});

/** Where the headings, rows and notices stand, and what stands in them, to a tenth of a pixel. */
const measured = (main) =>
  main.evaluate((page) => {
    // Out of sight a row is not laid out, and has a height that is only guessed.
    page.querySelectorAll('[data-row]').forEach((row) => {
      row.style.contentVisibility = 'visible';
    });
    const round = (value) => Math.round(value * 10) / 10;
    const inside = (one, what) => {
      const outer = one.getBoundingClientRect();
      return [...one.querySelectorAll(what)]
        .filter((child) => child.getClientRects().length > 0)
        .map((child) => {
          const { top, bottom } = child.getBoundingClientRect();
          // The line is the last pixel of a heading or a row.
          return [round(top - outer.top), round(outer.bottom - 1 - bottom)];
        });
    };
    const height = (one) => round(one.getBoundingClientRect().height);
    const groups = [...page.querySelectorAll('[data-group]')];
    return {
      headings: [...page.querySelectorAll('[data-heading]')].map(height),
      names: [...page.querySelectorAll('[data-heading] h2 button')].map(height),
      acts: [...page.querySelectorAll('[data-heading]')].flatMap((one) =>
        inside(one, ':scope > :not(h2) button, :scope > button')
      ),
      before: groups
        .slice(1)
        .map((one, at) =>
          round(one.getBoundingClientRect().top - groups[at].getBoundingClientRect().bottom)
        ),
      rows: [...page.querySelectorAll('[data-row]')].flatMap((one) =>
        inside(one, ':scope > *, button')
      ),
      notices: [
        ...page.querySelectorAll('[data-heading] + [role="alert"], [data-heading] + [data-topic]'),
      ].map((one) =>
        round(
          one.getBoundingClientRect().top +
            parseFloat(getComputedStyle(one).paddingTop) * (one.matches('[data-topic]') ? 1 : 0) -
            one.previousElementSibling.getBoundingClientRect().bottom
        )
      ),
      after: [...page.querySelectorAll('[data-heading] + [role="alert"] + ul')].map((one) =>
        round(
          one.getBoundingClientRect().top -
            one.previousElementSibling.getBoundingClientRect().bottom
        )
      ),
      oneLine: height(page.querySelector('[data-row="!general:harbor.example"]')),
    };
  });
const near = (sides) => sides.filter((pair) => pair.some((side) => side < 12));

check('a line keeps 12 px from what stands above and below it', async (view) => {
  for (const query of ['', 'admin=1', 'admin=1&listing=fail']) {
    const at = await open(view, query);
    if (query.includes('fail')) await at.main.getByRole('alert').first().waitFor();
    const { headings, names, acts, before, rows, notices, after, oneLine } = await measured(
      at.main
    );
    assert.ok(headings.length > 1 && names.length > 1 && rows.length > 6, query);
    assert.deepEqual([...new Set(headings)], [57], `${query}: headings and their line`);
    assert.deepEqual([...new Set(names)], [56], `${query}: the names take the whole height`);
    assert.deepEqual(near(acts), [], `${query}: buttons of the headings`);
    assert.deepEqual([...new Set(before)], [12], `${query}: before a group`);
    assert.deepEqual(near(rows), [], `${query}: what stands in the rows`);
    assert.deepEqual(
      notices.filter((distance) => distance !== 12),
      [],
      `${query}: notices`
    );
    if (query.includes('fail')) assert.ok(after.length > 0, 'a notice is there');
    assert.deepEqual(
      after.filter((distance) => distance !== 12),
      [],
      `${query}: under notices`
    );
    assert.equal(oneLine, 66);
    await at.done();
  }
});

check('a heading that folds shows the pointer by its arrow alone', async (view) => {
  const at = await open(view);
  const name = at.main.locator('[data-heading] h2 button').first();
  const look = () =>
    name.evaluate((one) => [
      getComputedStyle(one).backgroundColor,
      getComputedStyle(one).boxShadow,
      getComputedStyle(one.querySelector('svg')).opacity,
    ]);
  assert.deepEqual(await look(), ['rgba(0, 0, 0, 0)', 'none', '0.8']);
  if (view === 'wide') await name.hover();
  else {
    await name.tap();
    await name.tap();
  }
  assert.deepEqual(await look(), ['rgba(0, 0, 0, 0)', 'none', view === 'wide' ? '1' : '0.8']);
  await at.done();
});

check(
  'two thousand rooms open and scroll',
  async (view) => {
    const at = await open(view, 'more=2000');
    const took = await at.page.evaluate(async () => {
      const start = performance.now();
      window.spacePage.world.change('!general:harbor.example', { name: 'Everyday' });
      await new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      });
      return performance.now() - start;
    });
    console.log(`     one change among 2,000 rooms: ${Math.round(took)} ms`);
    assert.equal((await at.rows()).length, 2011);
    await at.main.getByPlaceholder(/Find a room/).fill('comets 1999');
    await eventually(at.rows, ['more1998']);
    await at.done();
  },
  ['wide', 'phone']
);

if (shots) {
  const picture = (name, view, query, act, options) =>
    check(
      `picture ${name}`,
      async () => {
        const at = await open(view, query, options);
        await at.page.waitForTimeout(300);
        await act?.(at);
        await at.page.waitForTimeout(150);
        await at.page.screenshot({ path: path.join(shots, `${name}.png`) });
        await at.done();
      },
      [view]
    );
  const members = { stored: { settings: { isPeopleDrawer: true } } };
  const twice = { deviceScaleFactor: 2 };
  const small = { ...twice, viewport: { width: 360, height: 780 } };
  const narrow = { viewport: { width: 760, height: 900 } };
  const button = (name) => (at) => at.page.getByRole('button', { name }).first().click();
  const menu = (name) => async (at) => {
    await at.main.getByRole('button', { name }).first().click();
    await at.page.getByRole('menu').waitFor();
  };
  const find = (words) => (at) => at.main.getByPlaceholder(/^Find a room/).fill(words);
  const leaveRoom = async (at) => {
    await choose(at, 'General', 'Leave room');
    await at.page.getByTestId('leave-prompt').waitFor();
  };
  const leaveSpace = async (at) => {
    await at.main.getByRole('button', { name: 'More options' }).click();
    await at.page.getByRole('menuitem', { name: 'Leave space' }).click();
    await at.page.getByTestId('leave-prompt').waitFor();
  };
  const PICTURES = [
    ['n-lobby.dark', 'wide', 'accounts=3', undefined, members],
    ['n-lobby.light', 'wide', '', undefined, { ...members, colorScheme: 'light' }],
    ['n-lobby-closed.dark', 'wide', 'rule=invite', undefined, members],
    ['n-lobby-admin.dark', 'wide', 'admin=1', undefined, members],
    ['n-lobby-add.dark', 'wide', 'admin=1', button(/^Add to/), members],
    ['n-lobby-more.dark', 'wide', 'admin=1', menu('Options for General'), members],
    ['n-lobby-arrange.dark', 'wide', 'admin=1', arrange, members],
    ['n-lobby-many.dark', 'wide', 'more=48', find('comets 4'), members],
    ['n-lobby-slow.dark', 'wide', 'listing=hold', undefined, members],
    ['n-lobby-broken.dark', 'wide', `listing=${BROKEN}`, broken, members],
    ['n-lobby-leave.dark', 'wide', '', leaveRoom, members],
    ['n-lobby-leave.phone', 'phone', '', leaveRoom, twice],
    ['n-lobby-leave-closed.dark', 'wide', 'rule=invite', leaveSpace, members],
    ['n-lobby.phone', 'phone', '', undefined, twice],
    ['n-lobby.phonelight', 'phone', '', undefined, { ...twice, colorScheme: 'light' }],
    ['n-lobby-admin.phone', 'phone', 'admin=1', undefined, twice],
    ['n-lobby-admin.small', 'phone', 'admin=1', undefined, small],
    ['n-lobby-arrange.phone', 'phone', 'admin=1', arrange, twice],
    ['n-lobby-closed.phone', 'phone', 'rule=invite', undefined, twice],
    ['n-lobby-few.phone', 'phone', 'few=1', undefined, twice],
    ['n-lobby-only.phone', 'phone', '', button(/^Not joined/), twice],
    ['n-lobby-menu.phone', 'phone', '', menu('Options for General'), twice],
    ['n-lobby-broken.phone', 'phone', `listing=${BROKEN}`, broken, twice],
    ['n-lobby.tablet', 'tablet', '', undefined, { viewport: { width: 1366, height: 1024 } }],
    ['n-lobby.tabletup', 'tablet', ''],
    ['n-lobby.narrow', 'wide', '', undefined, narrow],
  ];
  PICTURES.forEach((one) => picture(...one));
}

let failed = 0;
const queue = checks.filter(
  ({ name }) => !only || only.split('|').some((part) => name.includes(part))
);
const work = async () => {
  for (let next = queue.shift(); next; next = queue.shift()) {
    try {
      await next.run(next.view);
      console.log(`ok   ${next.name}`);
    } catch (error) {
      failed += 1;
      console.log(`FAIL ${next.name}\n${error?.stack ?? error}`);
    }
  }
};
const total = queue.length;
await Promise.all(Array.from({ length: 4 }, work));
await browser.close();
console.log(`${total - failed} of ${total} checks passed`);
process.exit(failed ? 1 : 0);
