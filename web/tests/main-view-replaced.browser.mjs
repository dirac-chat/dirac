// People the user verified by hand whose identity was replaced since, in the
// whole app on the mock backend: the line above the message box, the messages
// held for them, and their card. `REPLACED_PICTURES` names a folder for
// pictures of it.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { pressSettled } from './support/pressAsItComes.mjs';

const HARBOR = '!harbor:example.org';
const LEDGER = '!ledger:example.org';
const [ADA, CLEO, DOV] = ['ada', 'cleo', 'dov'].map((name) => `@${name}:example.org`);
const ME = '@robin:example.org';
const PIER = 'See you at the pier';
const TEXT = 'Yes, it hangs behind the door';
const at = `/home/${HARBOR}`;
const pictures = process.env.REPLACED_PICTURES;

const lineOf = (view, userId) => view.page.locator(`[data-replaced-line="${userId}"]`);
const lines = (view) => view.page.locator('[data-replaced-line]').count();
const held = (view) => view.timeline.locator('[data-send-state="failed"]');
const names = async (place, ...expected) =>
  eventually(
    async () => {
      const text = await place.innerText();
      return expected.filter((name) => text.includes(name));
    },
    expected,
    'the names'
  );
const picture = async (view, name) => {
  if (!pictures) return;
  await view.page.waitForTimeout(500);
  await view.page.screenshot({ path: `${pictures}/${name}.png` });
};
const replace = async (view, ...userIds) => {
  await view.message(PIER).waitFor();
  await view.world('setReplaced', HARBOR, userIds);
};
/** That Dov is asked to verify once more; whether by a camera is the browser's. */
const asksAgain = (view) =>
  eventually(
    async () => (await view.asked('verification.requestUser')).map(({ userId }) => userId),
    [DOV]
  );
const send = async (view, text) => {
  await view.composer.click();
  await view.page.keyboard.type(text);
  await view.button('Send').click();
  await view.message(text).waitFor();
};
/** That everything of it is within the window, and none of it lies over another. */
const fits = async (view, place) => {
  const [box, buttons] = await Promise.all([
    place.boundingBox(),
    place
      .getByRole('button')
      .evaluateAll((all) => all.map((one) => one.getBoundingClientRect().toJSON())),
  ]);
  const { width } = view.page.viewportSize();
  [box, ...buttons].forEach((one) => assert.ok(one.x >= 0 && one.x + one.width <= width));
  buttons.slice(1).forEach((one, i) => {
    const before = buttons[i];
    assert.ok(one.y >= before.bottom || one.x >= before.right, 'buttons lie over each other');
  });
};

/** As a person does, who saw it come: a press right then was not meant for it. */
const sendAnyway = async (place) => {
  const button = place.getByRole('button', { name: 'Send Anyway', exact: true });
  await button.waitFor();
  await button.page().waitForTimeout(600);
  await button.click();
};
/**
 * Presses, in the first frame that has it, the Send Anyway that comes where `place` begins.
 */
const pressAsItComes = async (view, place, act) => {
  const { x, y, width, height } = await place.boundingBox();
  const pressed = view.page.evaluate(
    ({ left, top }) =>
      new Promise((resolve) => {
        const look = () => {
          const button = document.elementFromPoint(left, top)?.closest('button');
          const there = Array.from(document.querySelectorAll('button')).some(
            (one) => one.textContent === 'Send Anyway'
          );
          if (!there) {
            requestAnimationFrame(look);
            return;
          }
          button?.click();
          resolve(button?.textContent);
        };
        look();
      }),
    { left: x + Math.min(40, width / 2), top: y + height / 2 }
  );
  await act();
  assert.equal(await pressed, 'Send Anyway', 'it comes there');
  await view.page.waitForTimeout(500);
  assert.deepEqual(await view.asked('user.giveUpVerification'), [], 'nothing is given out');
  await sendAnyway(view.page);
  await view.askedFor('user.giveUpVerification', { userIds: [DOV] });
};

await mainViewSuite((check) => {
  for (const phone of [false, true]) {
    for (const theme of pictures ? ['light', 'dark'] : ['light']) {
      const settings = { useSystemTheme: false, themeId: `${theme}-theme` };
      const where = `${phone ? 'phone' : 'desktop'}-${theme}`;
      check(
        `a message is held until the user answers: ${where}`,
        { at, phone, settings },
        async (view) => {
          await view.message(PIER).waitFor();
          assert.equal(await lines(view), 0, 'nobody was replaced');
          await replace(view, DOV);
          const line = lineOf(view, DOV);
          await names(line, 'Dov Ashby');
          await fits(view, line);
          await picture(view, `${where}-line`);

          await send(view, TEXT);
          await names(held(view), 'Dov Ashby');
          await fits(view, held(view));
          await picture(view, `${where}-held`);
          // Only the user's answer sends it.
          if (!phone) {
            await view.message(TEXT).click({ button: 'right' });
            await view.over.getByRole('button', { name: 'Delete', exact: true }).waitFor();
            assert.equal(await view.over.getByRole('button', { name: /Resend|Retry/ }).count(), 0);
            await view.page.keyboard.press('Escape');
          }

          await sendAnyway(held(view));
          await held(view).waitFor({ state: 'detached' });
          await view.askedFor('user.giveUpVerification', { userIds: [DOV] });
          assert.deepEqual(await view.asked('timeline.retry'), []);
          await view.message(TEXT).waitFor();
          await eventually(() => lines(view), 0, 'the line goes with it');
        }
      );

      check(`the card says it too: ${where}`, { at, phone, settings }, async (view) => {
        await view.message(PIER).waitFor();
        await view.world('push', HARBOR, { id: '$dov', sender: DOV, text: 'New phone' });
        await replace(view, DOV);
        await view.timeline
          .locator('[data-item-id="$dov"]')
          .getByRole('button', { name: /^Profile of/ })
          .click();
        const card = view.page.getByTestId('user-profile');
        await card.getByText('The identity you verified has changed').waitFor();
        await picture(view, `${where}-card`);
        await card.getByRole('button', { name: 'Verify Again', exact: true }).click();
        await asksAgain(view);
      });
    }
  }

  for (const messageLayout of [0, 1]) {
    check(
      `everything can be reached on a narrow phone with large letters, layout ${messageLayout}`,
      { at, phone: true, settings: { messageLayout, pageZoom: 130 } },
      async (view) => {
        await view.page.setViewportSize({ width: 320, height: 640 });
        await replace(view, DOV);
        await fits(view, lineOf(view, DOV));
        await send(view, TEXT);
        await names(held(view), 'Dov Ashby');
        await fits(view, held(view));
      }
    );
  }

  check('verified again, the messages go by themselves', { at }, async (view) => {
    await replace(view, DOV);
    await send(view, TEXT);
    await held(view).waitFor();
    await lineOf(view, DOV).getByRole('button', { name: 'Verify Again', exact: true }).click();
    await asksAgain(view);
    await view.world('setReplaced', HARBOR, []);
    await held(view).waitFor({ state: 'detached' });
    await eventually(() => lines(view), 0);
    assert.deepEqual(await view.asked('user.giveUpVerification'), []);
  });

  check('of several, the line names one after the other', { at }, async (view) => {
    await replace(view, CLEO, DOV);
    await names(lineOf(view, CLEO), 'Cleo Marsh');
    assert.equal(await lines(view), 1);
    await send(view, TEXT);
    await names(held(view), 'Cleo Marsh', 'Dov Ashby');
    await fits(view, held(view));
    await picture(view, 'several');
    await view.world('setReplaced', HARBOR, [DOV]);
    await names(lineOf(view, DOV), 'Dov Ashby');
    assert.equal(await lines(view), 1);
    // It names whom it waits for by now.
    await eventually(async () => (await held(view).innerText()).includes('Cleo Marsh'), false);
    await view.world('setReplaced', HARBOR, [ADA, DOV]);
    await names(held(view), 'Ada Quill', 'Dov Ashby');
    await sendAnyway(held(view));
    await view.askedFor('user.giveUpVerification', { userIds: [ADA, DOV] });
  });

  check('the line is put away, the message still held', { at }, async (view) => {
    await replace(view, DOV);
    await lineOf(view, DOV).getByRole('button', { name: 'Close', exact: true }).click();
    await eventually(() => lines(view), 0);
    await send(view, TEXT);
    await held(view).waitFor();
    assert.equal(await lines(view), 0);
    // Put away in this room alone, and for those it named.
    await view.row('Ledger').click();
    await eventually(() => view.title.innerText(), 'Ledger');
    await view.row('Harbor Plans').click();
    await held(view).waitFor();
    assert.equal(await lines(view), 0, 'also back in the room');
    await view.world('setReplaced', HARBOR, [CLEO, DOV]);
    await names(lineOf(view, CLEO), 'Cleo Marsh');
    // Verified again and replaced once more, it is news again.
    await lineOf(view, CLEO).getByRole('button', { name: 'Close', exact: true }).click();
    await view.world('setReplaced', HARBOR, [CLEO]);
    await eventually(() => lines(view), 0);
    await view.world('setReplaced', HARBOR, []);
    await held(view).waitFor({ state: 'detached' });
    await view.world('setReplaced', HARBOR, [CLEO, DOV]);
    await lineOf(view, CLEO).getByRole('button', { name: 'Close', exact: true }).click();
    await names(lineOf(view, DOV), 'Dov Ashby');
    await lineOf(view, DOV).getByRole('button', { name: 'Close', exact: true }).click();
    await eventually(() => lines(view), 0);
  });

  for (const phone of [false, true]) {
    check(
      `an invitation goes, the keys of the history wait: ${phone ? 'phone' : 'desktop'}`,
      { at: `/home/${LEDGER}`, phone },
      async (view) => {
        await eventually(() => view.title.innerText(), 'Ledger');
        await view.world('setReplaced', HARBOR, [DOV]);
        await view.button('More options').first().click();
        // On a phone the menu is a sheet, and the box a page of its own.
        await view.page.getByText('Invite', { exact: true }).click();
        const field = view.page.getByRole('combobox', { name: 'Invite to Ledger' });
        await field.fill(DOV);
        await field.press('Enter');
        await view.page.getByRole('button', { name: 'Invite', exact: true }).last().click();
        const notice = view.page.locator('[data-testid="history-share-notice"]');
        await names(notice, 'Dov Ashby');
        assert.equal(await notice.getAttribute('data-held'), 'true');
        await fits(view, notice);
        await picture(view, `${phone ? 'phone' : 'desktop'}-invited`);
        assert.deepEqual(await view.asked('room.shareHistory'), [], 'nothing asks for them again');
        await notice.getByRole('button', { name: 'Verify Again', exact: true }).click();
        await asksAgain(view);

        await sendAnyway(notice);
        await view.askedFor('user.giveUpVerification', { userIds: [DOV] });
        await notice.getByText('were sent to 2 of').waitFor();
        await view.askedFor('room.shareHistory', { roomId: LEDGER, userId: DOV });
        assert.equal(await notice.getAttribute('data-held'), null);
      }
    );
  }

  for (const phone of [false, true]) {
    const where = phone ? 'phone' : 'desktop';
    check(
      `a press meant for another button of the card sends no keys: ${where}`,
      { at, phone },
      async (view) => {
        await view.message(PIER).waitFor();
        await view.world('push', HARBOR, { id: '$dov', sender: DOV, text: 'New phone' });
        await view.timeline
          .locator('[data-item-id="$dov"]')
          .getByRole('button', { name: /^Profile of/ })
          .click();
        const card = view.page.getByTestId('user-profile');
        const write = card.getByRole('button', { name: 'Message', exact: true });
        await write.waitFor();
        await view.page.waitForTimeout(700);
        const share = { t: 'identityReplaced' };
        await pressAsItComes(view, write, () =>
          view.world('setHeldHistory', HARBOR, [{ userId: DOV, share }])
        );
      }
    );
  }

  check('a press on its way to Cancel sends no held message', { at, phone: true }, async (view) => {
    await replace(view, DOV);
    const since = await view.page.evaluate(() => Date.now() - 60_000);
    const sendState = { t: 'pending', since };
    await view.world('push', HARBOR, {
      id: 'late',
      eventId: null,
      sender: ME,
      text: TEXT,
      sendState,
    });
    const cancel = view.timeline.getByRole('button', { name: 'Cancel', exact: true });
    await cancel.waitFor();
    await view.page.waitForTimeout(700);
    const reason = { t: 'identityReplaced', userIds: [DOV] };
    await pressAsItComes(view, cancel, () =>
      view.world('patch', HARBOR, 'late', { sendState: { t: 'failed', reason, error: '' } })
    );
  });

  check('a press sends no held message as its button moves', { at }, async (view) => {
    await replace(view, DOV);
    await send(view, TEXT);
    const button = held(view).getByRole('button', { name: 'Send Anyway', exact: true });
    await button.waitFor();
    await view.page.waitForTimeout(600);
    // The page is told of the press before it draws anything.
    await button.evaluate((one) => {
      one.closest('[data-send-state]').style.marginLeft = '40px';
      one.click();
    });
    await view.page.waitForTimeout(600);
    assert.deepEqual(await view.asked('user.giveUpVerification'), []);
    // Nor right after a move that the page has drawn.
    await button.evaluate(
      (one) =>
        new Promise((resolve) => {
          one.closest('[data-send-state]').style.marginLeft = '';
          setTimeout(() => {
            one.click();
            resolve();
          }, 120);
        })
    );
    await view.page.waitForTimeout(600);
    assert.deepEqual(await view.asked('user.giveUpVerification'), []);
    // Once it has stood there for a while, the first press counts.
    await button.evaluate((one) => {
      one.closest('[data-send-state]').style.marginLeft = '40px';
    });
    await view.page.waitForTimeout(600);
    await button.click();
    await view.askedFor('user.giveUpVerification', { userIds: [DOV] });
  });

  check('a press gives up nobody who has just come', { at, phone: true }, async (view) => {
    await replace(view, DOV);
    await send(view, TEXT);
    const button = held(view).getByRole('button', { name: 'Send Anyway', exact: true });
    await button.waitFor();
    await view.page.waitForTimeout(600);
    const moved = button.evaluate(
      (one) =>
        new Promise((resolve) => {
          const { left, top } = one.getBoundingClientRect();
          const look = () => {
            if (!one.closest('[data-send-state]').textContent.includes('Cleo')) {
              requestAnimationFrame(look);
              return;
            }
            const now = one.getBoundingClientRect();
            one.click();
            resolve([now.left - left, now.top - top]);
          };
          look();
        })
    );
    await view.world('setReplaced', HARBOR, [CLEO]);
    assert.deepEqual(await moved, [0, 0], 'the button stays where it was');
    await view.page.waitForTimeout(600);
    assert.deepEqual(await view.asked('user.giveUpVerification'), []);
    await button.click();
    await view.askedFor('user.giveUpVerification', { userIds: [CLEO] });
  });

  // The page was loaded anew since the invitation: it has only what the backend says.
  check('keys that could not go say so on the card', { at }, async (view) => {
    await view.message(PIER).waitFor();
    await view.world('push', HARBOR, { id: '$dov', sender: DOV, text: 'New phone' });
    const standing = (share) => view.world('setHeldHistory', HARBOR, [{ userId: DOV, share }]);
    await standing({ t: 'failed', error: 'The homeserver is busy' });
    await view.timeline
      .locator('[data-item-id="$dov"]')
      .getByRole('button', { name: /^Profile of/ })
      .click();
    const notice = view.page
      .getByTestId('user-profile')
      .locator('[data-testid="history-share-notice"]');
    await names(notice, 'The homeserver is busy');
    await notice.getByRole('button', { name: 'Try Again', exact: true }).click();
    await view.askedFor('room.shareHistory', { roomId: HARBOR, userId: DOV });

    await standing({ t: 'tooLate' });
    await names(notice, 'Dov Ashby');
    assert.equal(await notice.getAttribute('data-too-late'), 'true');
    assert.equal(await notice.getByRole('button').count(), 0, 'nothing can be done');
    await fits(view, notice);
  });

  check('a held message can be deleted', { at }, async (view) => {
    await replace(view, DOV);
    await send(view, TEXT);
    await pressSettled(held(view).getByRole('button', { name: 'Delete', exact: true }));
    await view.message(TEXT).waitFor({ state: 'detached' });
    assert.equal(await lines(view), 1, 'the line stays');
  });

  check('another room knows nothing of it', { at }, async (view) => {
    await replace(view, DOV);
    await lineOf(view, DOV).waitFor();
    await view.row('Ledger').click();
    await eventually(() => view.title.innerText(), 'Ledger');
    await eventually(() => lines(view), 0);
  });

  check('what went wrong with an answer is said beside it', { at }, async (view) => {
    await replace(view, DOV);
    await send(view, TEXT);
    await view.world('refuseOnce', 'user.giveUpVerification', 'The store is busy', 'internal');
    await sendAnyway(held(view));
    await names(held(view), 'The store is busy');
    await sendAnyway(held(view));
    await held(view).waitFor({ state: 'detached' });
  });
});
