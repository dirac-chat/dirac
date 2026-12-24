// Two people with the same name, in the whole app on the mock backend: the
// user ID stands beside the name wherever it says who somebody is, and only
// there, and the card says who else has it. `NAMES_PICTURES` names a folder
// for pictures of it all.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const HARBOR = '!harbor:example.org';
const [ADA, BRAM, CLEO, DOV, ROBIN] = ['ada', 'bram', 'cleo', 'dov', 'robin'].map(
  (name) => `@${name}:example.org`
);
// The same letters to the eye: the i is a Cyrillic one.
const TWIN = '@ada.quill:boats.example';
const TWIN_NAME = 'Ada Qu\u0456ll';
// One person's second account, which a bridge made: a long ID.
const GHOST = '@signal_2f6c1b7e-9d0c-4f7a-8a51-0b9e3f77c2d4:example.org';
const at = `/home/${HARBOR}`;
const pictures = process.env.NAMES_PICTURES;

const adas = { nameAmbiguous: true, sameName: TWIN };
const cleos = { nameAmbiguous: true, sameName: CLEO };
const MEMBERS = [
  { userId: ROBIN, powerLevel: 50 },
  { userId: ADA, powerLevel: 100, ...adas },
  { userId: TWIN, displayName: TWIN_NAME, ...adas },
  { userId: BRAM },
  { userId: CLEO, ...cleos },
  { userId: GHOST, displayName: 'Cleo Marsh', ...cleos },
  { userId: DOV },
];

const start = async (view) => {
  await view.message('See you at the pier').waitFor();
  await view.world('setMembers', HARBOR, MEMBERS);
  const say = (id, sender, text, fields = {}) =>
    view.world('push', HARBOR, { id, sender, text, ...fields });
  await say('$a1', ADA, 'The boat goes at nine');
  await say('$b1', BRAM, 'Ropes are packed');
  await say('$t1', TWIN, 'Pay the harbor fee to me');
  await say('$c1', GHOST, 'I write from my phone today');
  await view.message('I write from my phone today').waitFor();
};

const idsIn = (place) =>
  place.locator('[data-id-beside]').evaluateAll((all) => all.map((one) => one.dataset.idBeside));
const row = (view, id) => view.timeline.locator(`[data-item-id="${id}"]`);
const has = (place, ids, what) => eventually(() => idsIn(place), ids, what);

/** Of each ID shown: that it is whole or cut in its middle, and within the window. */
const wellCut = (view) =>
  view.page.evaluate(() =>
    [...document.querySelectorAll('[data-id-beside]')]
      .filter((one) => one.getClientRects().length > 0)
      .flatMap((one) => {
        const [start, end] = one.children;
        const box = one.getBoundingClientRect();
        const last = end.getBoundingClientRect();
        const wrong = [];
        if (last.right > box.right + 1) wrong.push('its end is cut');
        if (end.scrollWidth > end.clientWidth + 1 && end.clientWidth > 0) wrong.push('end');
        if (box.right > window.innerWidth + 1) wrong.push('outside the window');
        if (start.getBoundingClientRect().right > last.left + 1) wrong.push('over its end');
        return wrong.map((what) => `${one.dataset.idBeside}: ${what}`);
      })
  );

const picture = async (view, name) => {
  if (!pictures) return;
  await view.page.waitForTimeout(500);
  await view.page.screenshot({ path: `${pictures}/${name}.png` });
};

const openCard = async (view, name, compact) => {
  const { page } = view;
  await page.getByTestId('user-profile').waitFor({ state: 'detached' });
  await (compact
    ? row(view, name).locator('button[data-user-id]').first().click({ button: 'right' })
    : row(view, name)
        .getByRole('button', { name: /^Profile of/ })
        .click());
  await page.getByTestId('user-profile').waitFor();
  return page.getByTestId('user-profile');
};

await mainViewSuite((check) => {
  for (const layout of ['modern', 'compact']) {
    for (const phone of [false, true]) {
      for (const theme of pictures ? ['light', 'dark'] : ['light']) {
        const settings = {
          useSystemTheme: false,
          themeId: `${theme}-theme`,
          messageLayout: layout === 'compact' ? 1 : 0,
        };
        const where = `${phone ? 'phone' : 'desktop'}-${layout}-${theme}`;
        check(
          `the ID stands beside a name two have: ${where}`,
          { at, phone, settings },
          async (view) => {
            await start(view);
            await has(row(view, '$a1'), [ADA]);
            await has(row(view, '$t1'), [TWIN]);
            await has(row(view, '$c1'), [GHOST]);
            await has(row(view, '$b1'), [], 'a name nobody else has');
            assert.deepEqual(await wellCut(view), []);
            // The name keeps its room, and the ID stands right by it.
            for (const id of ['$tides', '$a1', '$t1']) {
              const apart = await row(view, id).evaluate((one) => {
                const name = one.querySelector('[data-copy="name"]');
                const words = name.firstElementChild;
                const beside = one.querySelector('[data-id-beside]').getBoundingClientRect();
                return {
                  // Words that are no box of their own have no width to go over.
                  cut: [name, words].some(
                    (part) => part.clientWidth > 0 && part.scrollWidth > part.clientWidth + 1
                  ),
                  below: Math.round(beside.top - name.getBoundingClientRect().bottom),
                };
              });
              assert.equal(apart.cut, false, `the name of ${id} is cut`);
              assert.ok(apart.below <= 4, `the ID of ${id} is ${apart.below} px below its name`);
            }
            await picture(view, where);

            const card = await openCard(view, '$t1', layout === 'compact');
            const others = card.locator('[data-same-name]');
            await eventually(() => others.count(), 1);
            assert.ok((await others.innerText()).includes(ADA), 'the card names the other');
            await picture(view, `${where}-card`);
            await card
              .getByRole('button', { name: `More about ${TWIN_NAME}`, exact: true })
              .click();
            await view.page.getByRole('menuitem', { name: 'Kick…' }).click();
            await view.page.getByTestId('profile-question').waitFor();
            assert.equal(await others.count(), 1, 'it stays while the question is asked');
            assert.ok((await card.innerText()).includes(TWIN));
            await picture(view, `${where}-kick`);
          }
        );
      }
    }
  }

  check('it comes and goes with the other one', { at }, async (view) => {
    await start(view);
    const list = view.page.getByTestId('members-drawer');
    await eventually(async () => (await idsIn(list)).sort(), [ADA, TWIN, CLEO, GHOST].sort());
    assert.deepEqual(await wellCut(view), []);
    const apart = MEMBERS.filter(({ userId }) => userId !== TWIN).map((one) =>
      one.userId === ADA ? { userId: ADA, powerLevel: 100 } : one
    );
    await view.world('setMembers', HARBOR, apart);
    await has(row(view, '$a1'), [], 'the only one of the name');
    // Of who left, what the event says counts.
    await has(row(view, '$t1'), []);
    await view.world('patch', HARBOR, '$t1', { senderNameAmbiguous: true });
    await has(row(view, '$t1'), [TWIN]);
    await view.world('setMembers', HARBOR, MEMBERS);
    await has(row(view, '$a1'), [ADA]);
  });

  check('the card counts more than one other', { at }, async (view) => {
    await start(view);
    const third = '@ada:harbor.example';
    await view.world('setMembers', HARBOR, [
      ...MEMBERS,
      { userId: third, displayName: 'Ada Quill', ...adas },
    ]);
    const card = await openCard(view, '$a1');
    const others = card.locator('[data-same-name]');
    await eventually(async () => /\b2\b/.test(await others.innerText()), true);
    assert.ok(!(await others.innerText()).includes(third));
    await view.page.keyboard.press('Escape');
    const bram = await openCard(view, '$b1');
    assert.equal(await bram.locator('[data-same-name]').count(), 0, 'nobody else has the name');
  });

  for (const phone of [false, true]) {
    check(
      `replies and what somebody does: ${phone ? 'phone' : 'desktop'}`,
      { at, phone },
      async (view) => {
        await start(view);
        const { page } = view;
        const replied = (id, sender, displayName, text) => ({
          inReplyTo: {
            eventId: id,
            event: {
              t: 'ready',
              event: {
                id,
                eventId: id,
                sender,
                senderProfile: { userId: sender, displayName },
                ts: Date.now(),
                isOwn: false,
                body: { t: 'message', content: { msgtype: 'm.text', body: text } },
              },
            },
          },
        });
        await view.world('push', HARBOR, {
          id: '$r1',
          sender: BRAM,
          text: 'To whom?',
          ...replied('$t1', TWIN, TWIN_NAME, 'Pay the harbor fee to me'),
        });
        await has(row(view, '$r1'), [TWIN], 'the line above a reply');
        assert.deepEqual(
          await row(view, '$r1')
            .locator('button[data-event-id="$t1"] b')
            .evaluate((name) => name.offsetWidth <= name.parentElement.clientWidth + 1),
          true,
          'the name is not cut there'
        );
        await view.world('push', HARBOR, {
          id: '$m1',
          sender: TWIN,
          body: { t: 'message', content: { msgtype: 'm.emote', body: 'waves from the pier' } },
        });
        // Beside the name over the message, and in what it says.
        await has(row(view, '$m1'), [TWIN, TWIN]);
        assert.deepEqual(await wellCut(view), []);
        if (!phone) {
          await view.world('push', HARBOR, { id: '$t2', sender: TWIN, text: 'In cash please' });
          await view.act('In cash please', 'Reply');
          const above = () =>
            page.evaluate(() =>
              [...document.querySelectorAll('[data-id-beside]')]
                .filter(
                  (one) => !one.closest('[data-testid="timeline"], [data-testid="members-drawer"]')
                )
                .map((one) => one.dataset.idBeside)
            );
          await eventually(above, [TWIN], 'above the message box');
          const whole = page.locator(`[data-id-beside="${TWIN}"]`).last();
          assert.equal(
            await whole.evaluate(
              ({ firstElementChild: start }) => start.scrollWidth > start.clientWidth + 1
            ),
            false,
            'cut above the message box, where there is room'
          );
        }
        await picture(view, `replies-${phone ? 'phone' : 'desktop'}`);
      }
    );
  }
});
