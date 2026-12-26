// The box "Create a room" and "Create a space": what it asks where, what is
// sent for each choice, what stays when something fails, and every way out of
// it, over the page of a space and over a stand-in for the start page, in a
// wide window, on a tablet and a phone.
//
// CREATE_ROOM_ONLY runs the checks whose name has it, or one of several with
// "|" between them; CREATE_ROOM_SHOTS is a directory to leave pictures in.
import assert from 'node:assert/strict';
import path from 'node:path';
import { unevenButtons } from './support/unevenButtons.mjs';
import { drawnPicture } from './support/drawnPicture.mjs';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';
import { takeCut } from './support/takeCut.mjs';

const origin = process.env.CREATE_ROOM_TEST_URL ?? 'http://127.0.0.1:8098';
const browser = await openHarnessBrowser(process.env.CREATE_ROOM_TEST_BROWSER ?? 'msedge');
const only = process.env.CREATE_ROOM_ONLY;
const shots = process.env.CREATE_ROOM_SHOTS;

const VIEWS = {
  wide: { viewport: { width: 1440, height: 900 } },
  tablet: { viewport: { width: 1024, height: 1366 }, hasTouch: true, isMobile: true },
  phone: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
};
const SPACE = '!nightsky:harbor.example';
const MADE = '!made1:harbor.example';
const ENCRYPTED =
  'Only the people in the room can read them, not the servers. This cannot be turned off later.';
const NOT_BEFORE = 'People who join without an invitation can’t read earlier messages.';
const PNG = drawnPicture(2, 2, (x) => (x < 0.5 ? [255, 0, 0] : [0, 0, 255]));

/**
 * Opens the start page, or the page of the space with `inSpace`.
 *
 * @param {string} view
 * @param {import('playwright-core').BrowserContextOptions & { inSpace?: boolean, query?: string }} [options]
 */
const open = async (view, { inSpace, query = '', ...options } = {}) => {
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
  page.setDefaultTimeout(8_000);
  const problems = [];
  page.on('pageerror', (error) => problems.push(String(error)));
  const hash = inSpace ? `#/${encodeURIComponent(SPACE)}/lobby/` : '#/home/start/';
  await page.goto(`${origin}/tests/space-rooms.html?admin=1&${query}${hash}`);
  await page.getByTestId(inSpace ? 'browse-rooms' : 'start').waitFor();
  const box = page.locator('form[data-create]');
  const calls = (method) =>
    page.evaluate(
      (name) => window.mockBackend.calls().filter((call) => call.method === name),
      method
    );
  return {
    page,
    context,
    box,
    calls,
    phone: view === 'phone',
    touch: view !== 'wide',
    name: box.getByLabel('Name', { exact: true }),
    submit: box.locator('button[type=submit]'),
    radio: (name) => box.getByRole('radio', { name, exact: true }),
    toggle: (name) => box.getByRole('switch', { name }),
    /** The bodies of `POST /createRoom` so far. */
    asked: async () => (await calls('room.create')).map((call) => call.params.request),
    /** How often the rights of a room were written. */
    rights: async () =>
      (await calls('raw.request')).filter(
        ({ params }) =>
          params.method === 'PUT' && params.path.includes('/state/m.room.power_levels/')
      ).length,
    /** The addresses the homeserver was asked for. */
    looked: async () =>
      (await calls('raw.request'))
        .map((call) => decodeURIComponent(call.params.path))
        .filter((one) => one.includes('/directory/room/'))
        .map((one) => one.split('/directory/room/')[1]),
    fail: (kind, words) =>
      page.evaluate(
        ([key, why]) => {
          if (why === undefined) delete window.spacePage.world.failing[key];
          else window.spacePage.world.failing[key] = why;
        },
        [kind, words]
      ),
    set: (fields) => page.evaluate((all) => Object.assign(window.spacePage.world, all), fields),
    stateOf: (roomId, type, key = '') =>
      page.evaluate(
        ([id, kind, name]) => window.spacePage.world.stateOf(id, kind, name),
        [roomId, type, key]
      ),
    done: async () => {
      const unhandled = await page.evaluate(() => window.mockBackend.unhandled());
      await context.close();
      assert.deepEqual(problems, [], 'errors on the page');
      assert.deepEqual(unhandled, [], 'asked the backend for something unknown');
    },
  };
};

/** Opens the box as one does there: from the start page, or by "Add" of the space. */
const ask = async (at, what = 'New room') => {
  const start = at.page.getByTestId('start');
  if (await start.count()) await start.getByRole('button', { name: what, exact: true }).click();
  else {
    await at.page.getByRole('button', { name: 'Add to Night Sky' }).first().click();
    await at.page.getByRole('menuitem', { name: what, exact: true }).click();
  }
  await at.box.waitFor();
  // What is offered follows the homeserver's own versions.
  await at.page.waitForTimeout(100);
};
const openBox = async (view, options, what) => {
  const at = await open(view, options);
  await ask(at, what);
  return at;
};
const gone = (at) => at.box.waitFor({ state: 'detached' });
const stateIn = (request, type) => request.initial_state.filter((one) => one.type === type);
const hashOf = (at) => at.page.evaluate(() => decodeURIComponent(window.location.hash));

const checks = [];
/** A check in each of the views named, or in all three. */
const check = (name, run, views = Object.keys(VIEWS)) =>
  views.forEach((view) => checks.push({ name: `${name} (${view})`, view, run }));
/** The words of each, without a picture's letters. */
const names = (locator) =>
  locator.evaluateAll((all) =>
    all.map((one) => {
      const copy = one.cloneNode(true);
      copy.querySelectorAll('[aria-hidden]').forEach((part) => part.remove());
      return copy.textContent.trim();
    })
  );
const eventually = async (read, wanted) => {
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
  assert.deepEqual(last, wanted);
};
const more = (at) => at.box.getByRole('button', { name: 'Advanced' }).click();

check('a private room: what it starts with, what is sent, and it opens', async (view) => {
  const at = await openBox(view);
  const { box, page, name, submit } = at;
  await box.getByRole('heading', { name: 'Create a room' }).waitFor();
  assert.equal(await box.getByText(/^In /).count(), 0);
  assert.deepEqual(await names(box.getByRole('radio')), ['Chat', 'Voice', 'Private', 'Public']);
  assert.equal(await at.radio('Private').getAttribute('aria-checked'), 'true');
  assert.equal(await at.toggle('Encrypt the messages').getAttribute('aria-checked'), 'true');
  await box.getByText(ENCRYPTED, { exact: true }).waitFor();
  assert.ok(await submit.isDisabled(), 'a room needs a name');
  if (!at.touch) {
    assert.ok(await name.evaluate((one) => one === document.activeElement), 'has the cursor');
  }
  await name.fill('   ');
  assert.ok(await submit.isDisabled());
  await name.fill('  Winter trip ');
  await box.getByLabel(/^Topic/).fill('Snow and stars.');
  await submit.click();
  await gone(at);
  assert.deepEqual(await at.asked(), [
    {
      name: 'Winter trip',
      topic: 'Snow and stars.',
      initial_state: [
        {
          type: 'm.room.encryption',
          state_key: '',
          content: { algorithm: 'm.megolm.v1.aes-sha2' },
        },
        { type: 'm.room.join_rules', state_key: '', content: { join_rule: 'invite' } },
      ],
    },
  ]);
  await page.getByTestId('room').waitFor();
  assert.equal(await hashOf(at), `#/home/${MADE}`);
  // Members can join its calls; the rest of its rights stay as they were made.
  assert.deepEqual(await at.stateOf(MADE, 'm.room.power_levels'), {
    events: { 'm.room.power_levels': 100, 'org.matrix.msc3401.call.member': 0 },
    users_default: 0,
    state_default: 50,
  });
  await at.done();
});

check('in a space: its members can join, and it is listed there', async (view) => {
  const at = await openBox(view, { inSpace: true });
  const { box, page } = at;
  await box.getByText('In Night Sky', { exact: true }).waitFor();
  assert.deepEqual((await names(box.getByRole('radio'))).slice(2), [
    'Space members',
    'Private',
    'Public',
  ]);
  assert.equal(await at.radio('Space members').getAttribute('aria-checked'), 'true');
  await box.getByText(`${ENCRYPTED} ${NOT_BEFORE}`, { exact: true }).waitFor();
  await at.name.fill('Winter trip');
  await at.submit.click();
  await gone(at);
  const [request] = await at.asked();
  assert.deepEqual(stateIn(request, 'm.room.join_rules')[0].content, {
    join_rule: 'restricted',
    allow: [{ type: 'm.room_membership', room_id: SPACE }],
  });
  assert.deepEqual(stateIn(request, 'm.space.parent'), [
    {
      type: 'm.space.parent',
      state_key: SPACE,
      content: { canonical: true, via: ['harbor.example', 'sky.example'] },
    },
  ]);
  assert.equal(stateIn(request, 'm.room.encryption').length, 1);
  assert.deepEqual(await at.stateOf(SPACE, 'm.space.child', MADE), {
    auto_join: false,
    suggested: false,
    via: ['harbor.example'],
  });
  await page.getByTestId('browse-rooms').locator(`[data-row="${MADE}"]`).waitFor();
  await at.done();
});

check('a voice room is one from its creation on, and can be encrypted too', async (view) => {
  const at = await openBox(view, {}, 'New voice room');
  assert.equal(await at.radio('Voice').getAttribute('aria-checked'), 'true');
  await at.box.getByText('Beta', { exact: true }).waitFor();
  await at.radio('Chat').click();
  assert.equal(await at.box.getByText('Beta', { exact: true }).count(), 0);
  await at.radio('Voice').click();
  await at.name.fill('Late talk');
  await at.submit.click();
  await gone(at);
  const [request] = await at.asked();
  assert.deepEqual(request.creation_content, { type: 'org.matrix.msc3417.call' });
  assert.deepEqual(stateIn(request, 'org.matrix.msc3401.call'), [
    { type: 'org.matrix.msc3401.call', state_key: '', content: {} },
  ]);
  assert.equal(stateIn(request, 'm.room.encryption').length, 1);
  assert.equal('power_level_content_override' in request, false);
  await at.done();
});

check('a space: neither chat nor voice nor encryption, and only its admins write', async (view) => {
  const at = await openBox(view, {}, 'New space');
  const { box } = at;
  await box.getByRole('heading', { name: 'Create a space' }).waitFor();
  assert.deepEqual(await names(box.getByRole('radio')), ['Private', 'Public']);
  assert.equal(await at.toggle('Encrypt the messages').count(), 0);
  await more(at);
  await box.getByText('Space version', { exact: true }).waitFor();
  await at.name.fill('Out there');
  await at.submit.click();
  await gone(at);
  assert.deepEqual(await at.asked(), [
    {
      name: 'Out there',
      creation_content: { type: 'm.space' },
      initial_state: [
        { type: 'm.room.join_rules', state_key: '', content: { join_rule: 'invite' } },
      ],
      power_level_content_override: { events_default: 50 },
    },
  ]);
  assert.equal(
    (await at.calls('room.setState')).length + (await at.rights()),
    0,
    'nobody calls in a space'
  );
  await eventually(() => hashOf(at), `#/${MADE}`);
  await at.done();
});

for (const inSpace of [false, true]) {
  const where = inSpace ? 'in a space' : 'in no space';
  /** @type {[string, number][]} */
  const cases = [
    ['nothing is said', 1],
    ['it is turned off', 0],
    ['it was Public in between', 1],
    ['it was turned off and Public in between', 0],
    ['it is Public', 0],
  ];
  for (const [choice, words] of cases) {
    check(
      `encryption ${where}, chat and voice, when ${choice}`,
      async (view) => {
        for (const voice of [false, true]) {
          const at = await openBox(view, { inSpace });
          if (voice) await at.radio('Voice').click();
          await at.name.fill('Trip');
          if (choice.includes('turned off')) await at.toggle('Encrypt the messages').click();
          if (choice.includes('Public')) {
            await at.radio('Public').click();
            assert.equal(await at.toggle('Encrypt the messages').count(), 0);
          }
          if (choice.includes('in between')) {
            await at.radio(inSpace ? 'Space members' : 'Private').click();
          }
          await at.submit.click();
          await gone(at);
          const [request] = await at.asked();
          assert.equal(stateIn(request, 'm.room.encryption').length, words);
          await at.done();
        }
      },
      ['wide']
    );
  }
}

check('the address follows the name, is made tidy, and is looked for once', async (view) => {
  const at = await openBox(view);
  const { box, name, submit } = at;
  await at.radio('Public').click();
  const address = box.getByLabel(/^Address/);
  // The page's time stands while the name is typed, however slow the machine is.
  const { clock } = at.page;
  await clock.install();
  await clock.pauseAt(Date.now() + 1000);
  await name.pressSequentially('Café Owls!');
  assert.equal(await address.inputValue(), 'cafe-owls');
  await box.getByText(':harbor.example', { exact: true }).waitFor();
  await clock.runFor(400);
  assert.deepEqual(await at.looked(), [], 'not before one stops typing');
  await clock.runFor(200);
  await eventually(at.looked, ['#cafe-owls:harbor.example']);
  await clock.resume();
  await address.fill('Books');
  assert.equal(await address.inputValue(), 'books');
  await box.getByText('This address is taken.', { exact: true }).waitFor();
  assert.ok(await submit.isDisabled(), 'nothing is made at an address somebody has');
  assert.equal(await address.getAttribute('aria-invalid'), 'true');
  // Edited, it no longer follows the name.
  await name.fill('Other');
  assert.equal(await address.inputValue(), 'books');
  await address.fill('');
  assert.ok(await submit.isEnabled(), 'a public room can do without');
  await address.fill('books');
  await box.getByText('This address is taken.', { exact: true }).waitFor();
  await address.fill('a'.repeat(300));
  await box.getByText('This address is too long.').waitFor();
  await address.fill('owls');
  await at.toggle('Show it in Explore Rooms').click();
  await eventually(at.looked, [
    '#cafe-owls:harbor.example',
    '#books:harbor.example',
    '#owls:harbor.example',
  ]);
  assert.equal(await box.getByText('This address is').count(), 0, 'only a problem is said');
  await submit.click();
  await gone(at);
  const [request] = await at.asked();
  assert.equal(request.room_alias_name, 'owls');
  assert.equal(request.visibility, 'public');
  await at.done();
});

check(
  'an address nobody could say anything about leaves the choice to the homeserver',
  async (view) => {
    const at = await openBox(view);
    await at.fail('directory', 'No way through.');
    await at.radio('Public').click();
    await at.name.fill('Owls');
    await eventually(at.looked, ['#owls:harbor.example']);
    assert.equal(await at.box.getByRole('alert').count(), 0);
    // Private again: neither the address nor the list goes along.
    await at.toggle('Show it in Explore Rooms').click();
    await at.radio('Private').click();
    await at.submit.click();
    await gone(at);
    const [request] = await at.asked();
    assert.equal('room_alias_name' in request, false);
    assert.equal('visibility' in request, false);
    await at.done();
  },
  ['wide']
);

check('founders are found by name or written out, and can be taken off', async (view) => {
  const at = await openBox(view);
  const { box, page } = at;
  await at.name.fill('Trip');
  await more(at);
  await box
    .getByText(
      'Founders have the same permissions as you. You can only add founders during setup. No one can revoke their role.'
    )
    .waitFor();
  const field = box.getByRole('combobox', { name: 'Founders' });
  await field.fill('i');
  assert.deepEqual(await names(box.getByRole('option')), [
    'Iris Vale@iris:harbor.example',
    'Finn@finn:harbor.example',
  ]);
  await field.press('Enter');
  await box.getByRole('button', { name: 'Remove Iris Vale' }).waitFor();
  assert.equal(await field.inputValue(), '');
  await field.fill('iris');
  assert.equal(await box.getByRole('option').count(), 0, 'nobody twice');
  await field.fill('@mika:harbor.example');
  assert.equal(await box.getByRole('option').count(), 0, 'one is a founder already');
  await field.fill('@new:lumen.example');
  await box.getByRole('option').click();
  await field.fill('fi');
  await field.press('Escape');
  assert.equal(await field.inputValue(), '');
  assert.equal(await box.count(), 1, 'Escape empties the field first');
  await field.fill('f');
  await field.press('ArrowDown');
  await field.press('Enter');
  assert.deepEqual(await at.asked(), [], 'Enter chooses a person here');
  await box.getByRole('button', { name: 'Remove Iris Vale' }).click();
  await at.submit.click();
  await gone(at);
  const [request] = await at.asked();
  assert.deepEqual(request.creation_content, {
    additional_creators: ['@new:lumen.example', '@finn:harbor.example'],
  });
  assert.equal(await page.getByRole('option').count(), 0);
  await at.done();
});

check('knocking, federation and the version, and what a version takes away', async (view) => {
  const at = await openBox(view, { inSpace: true });
  const { box, page } = at;
  await at.name.fill('Trip');
  await more(at);
  const pick = async (label) => {
    await box.getByRole('button', { name: /^Room version/ }).click();
    await page.getByRole('menu').waitFor();
    const labels = await names(page.getByRole('menuitemradio'));
    assert.ok(labels.includes(label), labels.join(', '));
    await page.getByRole('menuitemradio', { name: label, exact: true }).click();
    return labels;
  };
  await box.getByText('People can ask to join.', { exact: true }).waitFor();
  await box
    .getByText('People from other servers can join. This cannot be changed later.', { exact: true })
    .waitFor();
  await at.toggle('Knock to join').click();
  await at.toggle('Allow federation').click();
  assert.deepEqual(await pick('9'), ['12 (usual)', '11', '9', '7', 'next (unstable)']);
  assert.equal(await box.getByRole('combobox').count(), 0, 'founders came with version 12');
  assert.equal(await at.toggle('Knock to join').count(), 0, 'members cannot knock before 10');
  assert.equal(await at.radio('Space members').getAttribute('aria-checked'), 'true');
  await pick('7');
  assert.equal(await at.radio('Space members').count(), 0, 'no space members before 8');
  assert.equal(await at.radio('Private').getAttribute('aria-checked'), 'true');
  assert.equal(await at.toggle('Knock to join').getAttribute('aria-checked'), 'true');
  await pick('11');
  await at.radio('Public').click();
  assert.equal(await at.toggle('Knock to join').count(), 0, 'nobody knocks at an open door');
  await at.radio('Space members').click();
  await at.submit.click();
  await gone(at);
  const [request] = await at.asked();
  assert.equal(request.room_version, '11');
  assert.deepEqual(request.creation_content, { 'm.federate': false });
  assert.equal(stateIn(request, 'm.room.join_rules')[0].content.join_rule, 'knock_restricted');
  await at.done();
});

const choosePicture = async (at) => {
  const chooser = at.page.waitForEvent('filechooser');
  await at.box.getByRole('button', { name: /^(Add a|Change the) picture$/ }).click();
  await (await chooser).setFiles({ name: 'owl.png', mimeType: 'image/png', buffer: PNG });
  await takeCut(at.page);
  await at.box.getByRole('button', { name: 'Remove the picture' }).waitFor();
};

check('a picture is uploaded with "Create", once, and a failure makes nothing', async (view) => {
  const at = await openBox(view);
  const { box } = at;
  await at.name.fill('Trip');
  await choosePicture(at);
  await box.getByRole('button', { name: 'Remove the picture' }).click();
  await box.getByRole('button', { name: 'Add a picture' }).waitFor();
  await choosePicture(at);
  assert.equal((await at.calls('media.upload')).length, 0, 'choosing uploads nothing');
  await at.fail('upload', 'The picture did not get through.');
  await at.submit.click();
  await box.getByRole('alert').getByText('The picture did not get through.').waitFor();
  assert.deepEqual(await at.asked(), []);
  assert.equal(await at.name.inputValue(), 'Trip');
  await at.fail('upload');
  await at.fail('create', 'Not today.');
  await at.submit.click();
  await box.getByRole('alert').getByText('Not today.').waitFor();
  await at.fail('create');
  await at.submit.click();
  await gone(at);
  assert.equal((await at.calls('media.upload')).length, 2, 'what is there is not sent again');
  const request = (await at.asked()).at(-1);
  assert.deepEqual(stateIn(request, 'm.room.avatar')[0].content, {
    url: 'mxc://harbor.example/new-picture',
  });
  await at.done();
});

check('refused, the box stays as it was filled in and says why', async (view) => {
  const at = await openBox(view);
  const { box, submit } = at;
  await at.name.fill('Trip');
  await box.getByLabel(/^Topic/).fill('Snow.');
  await at.fail('create', 'limit');
  await submit.click();
  await box
    .getByRole('alert')
    .getByText('Too many rooms in a short time. Try again in 2 minutes.')
    .waitFor();
  assert.ok(await submit.isEnabled());
  assert.equal(await box.getByLabel(/^Topic/).inputValue(), 'Snow.');
  assert.deepEqual(await unevenButtons(at.page), []);
  await at.name.fill('Trips');
  assert.equal(await box.getByRole('alert').count(), 0, 'gone once something changes');
  await at.fail('create');
  await submit.click();
  await gone(at);
  await at.done();
});

check('without calls for its members the room is there, and is not made twice', async (view) => {
  const at = await openBox(view);
  const { box, page } = at;
  await at.name.fill('Trip');
  await at.fail('m.room.power_levels', 'You may not.');
  await at.submit.click();
  const notice = box.getByTestId('left-over');
  await notice.getByText('The room was created, but members can’t join calls yet.').waitFor();
  await notice.getByText('You may not.').waitFor();
  assert.equal(await at.submit.count(), 0, 'a second one cannot be made');
  assert.ok(await at.name.isDisabled());
  assert.deepEqual(await unevenButtons(page), []);
  // Right after the room was made a refusal can be a homeserver that does not
  // have it in place yet; the user's own new try is one.
  assert.equal(await at.rights(), 4);
  await notice.getByRole('button', { name: 'Try again' }).click();
  await eventually(at.rights, 5);
  await notice.getByText('You may not.').waitFor();
  await at.fail('m.room.power_levels');
  await notice.getByRole('button', { name: 'Try again' }).click();
  await gone(at);
  // On a phone the box first takes back its own step in the history.
  await eventually(() => hashOf(at), `#/home/${MADE}`);
  assert.equal(await page.getByTestId('left-over').count(), 0);
  assert.equal((await at.asked()).length, 1);
  await at.done();
});

check('opened with something left, the room says it until it is done', async (view) => {
  const at = await openBox(view);
  await at.name.fill('Trip');
  await at.fail('m.room.power_levels', 'You may not.');
  await at.submit.click();
  await at.box.getByRole('button', { name: 'Open the room' }).click();
  await gone(at);
  const notice = at.page.getByTestId('room').getByTestId('left-over');
  await notice.waitFor();
  await at.fail('m.room.power_levels');
  await notice.getByRole('button', { name: 'Try again' }).click();
  await notice.waitFor({ state: 'detached' });
  await at.done();
});

check('not in its space, it can be put there from the box and from the page', async (view) => {
  const at = await openBox(view, { inSpace: true });
  const { box, page } = at;
  await at.name.fill('Trip');
  await at.fail('m.space.child', 'The space said no.');
  await at.fail('m.room.power_levels', 'You may not.');
  await at.submit.click();
  await box.getByText('The room was created but isn’t listed in Night Sky yet.').waitFor();
  await box.getByText('The room was created, but members can’t join calls yet.').waitFor();
  await box.getByRole('button', { name: 'Close', exact: true }).last().click();
  await gone(at);
  const notice = page.getByTestId('browse-rooms').getByTestId('left-over');
  await notice.getByText('“Trip” was created but isn’t listed in Night Sky yet.').waitFor();
  assert.deepEqual(await unevenButtons(page), []);
  await at.fail('m.space.child');
  await notice.getByRole('button', { name: 'Try again' }).first().click();
  await page.getByTestId('browse-rooms').locator(`[data-row="${MADE}"]`).waitFor();
  await notice.getByText('“Trip” was created, but members can’t join calls yet.').waitFor();
  await at.fail('m.room.power_levels');
  await notice.getByRole('button', { name: 'Try again' }).click();
  await notice.waitFor({ state: 'detached' });
  assert.equal((await at.asked()).length, 1);
  await at.done();
});

check('while it is made nothing can be changed, and closing does not stop it', async (view) => {
  const at = await openBox(view, { inSpace: true });
  await at.name.fill('Trip');
  await at.set({ holdWrites: true });
  await at.submit.dblclick();
  await eventually(() => at.submit.getAttribute('aria-busy'), 'true');
  assert.ok(await at.name.isDisabled());
  await at.box.getByRole('button', { name: 'Cancel' }).click();
  await gone(at);
  await at.set({ holdWrites: false });
  await at.page.evaluate(() => window.spacePage.world.releaseWrites());
  await at.page.getByTestId('browse-rooms').locator(`[data-row="${MADE}"]`).waitFor();
  assert.equal((await at.asked()).length, 1);
  await at.done();
});

check('the room opens once it is in the list, not before', async (view) => {
  const at = await openBox(view);
  await at.name.fill('Trip');
  await at.set({ holdArrival: true });
  await at.submit.click();
  await eventually(async () => (await at.asked()).length, 1);
  // Its members can call at once: that does not wait for the list.
  await eventually(at.rights, 1);
  await at.page.waitForTimeout(200);
  assert.equal(await at.page.getByTestId('left-over').count(), 0);
  assert.equal(await at.box.count(), 1);
  assert.equal(await at.page.getByTestId('room').count(), 0);
  await at.page.evaluate(() => window.spacePage.world.arrive());
  await gone(at);
  await at.page.getByTestId('room').waitFor();
  assert.equal(await at.rights(), 1);
  // Back leads to where the box was opened, not to an empty step before it.
  await at.page.goBack();
  await at.page.getByTestId('start').waitFor();
  assert.equal(await at.box.count(), 0);
  await at.done();
});

check('every way out leaves one where one was, and what was typed is gone', async (view) => {
  const at = await openBox(view, { inSpace: true });
  const { page, box } = at;
  const before = await hashOf(at);
  const ways = [
    () => box.getByRole('button', { name: 'Cancel' }).click(),
    () => box.getByRole('button', { name: 'Close', exact: true }).click(),
    // The first one leaves the field that was typed in.
    async () => {
      await page.keyboard.press('Escape');
      assert.equal(await at.name.inputValue(), 'Typed');
      await page.keyboard.press('Escape');
    },
  ];
  if (at.touch) ways.push(() => page.goBack());
  for (const way of ways) {
    await at.name.fill('Typed');
    await way();
    await gone(at);
    assert.equal(await hashOf(at), before);
    await page.getByTestId('browse-rooms').waitFor();
    await ask(at);
    assert.equal(await at.name.inputValue(), '');
  }
  if (!at.phone) {
    await at.name.fill('Typed');
    await page.mouse.click(8, 400);
    await page.waitForTimeout(100);
    assert.equal(await at.name.inputValue(), 'Typed', 'a click beside it does nothing');
  }
  await at.done();
});

check(
  'closed, the focus is back where it was',
  async (view) => {
    const at = await openBox(view);
    await at.page.keyboard.press('Escape');
    await gone(at);
    await eventually(() => at.page.evaluate(() => document.activeElement?.textContent), 'New room');
    const inSpace = await openBox(view, { inSpace: true });
    await inSpace.page.keyboard.press('Escape');
    await gone(inSpace);
    await eventually(
      () => inSpace.page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'Add to Night Sky'
    );
    await at.done();
    await inSpace.done();
  },
  ['wide', 'tablet']
);

check(
  'a window made narrow and wide again keeps what was typed',
  async (view) => {
    const at = await openBox(view);
    await at.name.fill('Typed');
    await at.radio('Public').click();
    for (const width of [390, 1024, 390, 1440]) {
      await at.page.setViewportSize({ width, height: 844 });
      await at.page.waitForTimeout(150);
      assert.equal(await at.name.inputValue(), 'Typed');
      assert.equal(await at.radio('Public').getAttribute('aria-checked'), 'true');
    }
    await at.done();
  },
  ['wide', 'phone']
);

check(
  'the keyboard is enough',
  async (view) => {
    const at = await openBox(view);
    const { page } = at;
    await page.keyboard.type('Trip');
    await at.radio('Private').focus();
    await page.keyboard.press('ArrowDown');
    assert.equal(await at.radio('Public').getAttribute('aria-checked'), 'true');
    await page.keyboard.press('ArrowUp');
    assert.equal(await at.radio('Private').getAttribute('aria-checked'), 'true');
    // Tab stays within the box.
    for (let tab = 0; tab < 24; tab += 1) {
      await page.keyboard.press('Tab');
      assert.ok(await at.box.evaluate((one) => one.contains(document.activeElement)));
    }
    await at.name.press('Enter');
    await gone(at);
    assert.equal((await at.asked()).length, 1);
    await at.done();
  },
  ['wide']
);

check('its buttons are even and in view, whatever is open and however low it is', async (view) => {
  const at = await openBox(view, { inSpace: true });
  const { page, box } = at;
  const inView = async (what) => {
    assert.deepEqual(await unevenButtons(page), [], what);
    const { width, height } = page.viewportSize();
    for (const button of [at.submit, box.getByRole('button', { name: 'Cancel' })]) {
      const at_ = await button.boundingBox();
      assert.ok(at_.y >= 0 && at_.y + at_.height <= height, `${what}: a button is off the page`);
      assert.ok(at_.x >= 0 && at_.x + at_.width <= width, what);
    }
    const wider = await box.evaluate((one) =>
      [...one.querySelectorAll('*')].some(
        (part) =>
          part.scrollWidth > part.clientWidth + 1 &&
          ['auto', 'scroll'].includes(getComputedStyle(part).overflowX)
      )
    );
    assert.equal(wider, false, `${what}: scrolls sideways`);
  };
  await inView('at first');
  await more(at);
  await inView('with everything open');
  await at.name.fill(`${'Donaudampfschifffahrts'.repeat(8)} and more words`);
  await at.radio('Public').click();
  await inView('with a long name');
  await page.setViewportSize({ ...page.viewportSize(), height: 420 });
  await page.waitForTimeout(100);
  await inView('in a low window');
  await at.done();
});

check(
  'everything can be hit with a finger',
  async (view) => {
    const at = await openBox(view, { inSpace: true });
    await more(at);
    await at.radio('Public').click();
    const small = await at.box.evaluate((one) =>
      [...one.querySelectorAll('button, input, textarea')]
        .map((part) => {
          const area = part.closest('label') ?? part;
          const { width, height } = area.getBoundingClientRect();
          const before = getComputedStyle(part, '::before');
          const more_ = before.position === 'absolute' && before.content !== 'none';
          const by = more_ ? -2 * parseFloat(before.top) : 0;
          return { what: part.ariaLabel ?? part.innerText, width, height: height + by };
        })
        .filter(({ height }) => height < 43.5)
    );
    assert.deepEqual(small, []);
    await at.done();
  },
  ['tablet', 'phone']
);

if (shots) {
  const twice = { deviceScaleFactor: 2 };
  const fill = (words) => (at) => at.name.fill(words);
  const all =
    (...steps) =>
    async (at) => {
      for (const step of steps) await step(at);
    };
  const isPublic = (at) => at.radio('Public').click();
  const founders = async (at) => {
    await more(at);
    await at.box.getByRole('combobox').fill('a');
    await at.box.locator('[data-create-scroll]').evaluate((one) => one.scrollTo(0, 9999));
  };
  const down = (at) =>
    at.box.locator('[data-create-scroll]').evaluate((one) => one.scrollTo(0, 9999));
  const taken = (at) => at.box.getByText('This address is taken.').waitFor();
  const free = (at) => at.page.waitForTimeout(800);
  const space = { inSpace: true };
  /** @type {[string, string, object?, Function?, string?][]} */
  const PICTURES = [
    ['n-create.dark', 'wide'],
    ['n-create.light', 'wide', { colorScheme: 'light' }],
    ['n-create-in.dark', 'wide', space, fill('Winter trip')],
    ['n-create-in.tablet', 'tablet', space, fill('Winter trip')],
    ['n-create-in.phone', 'phone', { ...space, ...twice }, fill('Winter trip')],
    ['n-create-more.dark', 'wide', {}, all(more, down)],
    ['n-create-founders.dark', 'wide', {}, founders],
    ['n-create-public.dark', 'wide', {}, all(fill('Winter trip'), isPublic, free)],
    ['n-create-taken.dark', 'wide', {}, all(fill('Books'), isPublic, taken)],
    ['n-create-space.dark', 'wide', {}, undefined, 'New space'],
    ['n-create.phone', 'phone', twice],
    ['n-create-more.phone', 'phone', twice, all(more, down)],
    ['n-create-space.phone', 'phone', twice, undefined, 'New space'],
  ];
  PICTURES.forEach(([name, view, options, then, what]) =>
    checks.push({
      name: `picture ${name}`,
      view,
      run: async () => {
        const at = await openBox(view, options, what);
        await then?.(at);
        await at.page.waitForTimeout(300);
        await at.page.screenshot({ path: path.join(shots, `${name}.png`) });
        await at.done();
      },
    })
  );
}

let failed = 0;
const queue = checks.filter(
  ({ name }) => !only || only.split('|').some((part) => name.includes(part))
);
const total = queue.length;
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
await Promise.all(Array.from({ length: 4 }, work));
await browser.close();
console.log(`${total - failed} of ${total} checks passed`);
process.exit(failed ? 1 : 0);
