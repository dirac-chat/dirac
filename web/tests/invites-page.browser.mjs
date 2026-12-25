// The Invites page of the whole app, on the mock backend: its groups, what is
// shown of a stranger, accepting and declining, everything at once, likely
// spam, and what it says while it looks senders up or when there is nothing.
import assert from 'node:assert/strict';
import { NOW, eventually, mainViewSuite } from './support/mainView.mjs';
import { tooNearLines } from './support/listMeasure.mjs';
import { unevenButtons } from './support/unevenButtons.mjs';
import { apart, pressTwice } from './support/pressTwice.mjs';

const ADA = { userId: '@ada:example.org', displayName: 'Ada Quill', avatarUrl: 'mxc://x.org/ada' };
const KIT = { userId: '@kit:far.example', displayName: 'Kit Moreau', avatarUrl: 'mxc://f.org/kit' };
const ZOE = { userId: '@zoe:far.example', displayName: 'Zoe' };
const WIN = { userId: '@win:spam.example', displayName: 'winbig' };
const LEDGER = '!ledger:example.org';
const AT = '/home/invites/';
const HOUR = 3_600_000;

const invite = (id, name, inviter, fields = {}, ago = 1) => ({
  roomId: `!${id}:example.org`,
  name,
  membership: 'invited',
  inviter,
  latest: {
    eventId: `$${id}`,
    sender: inviter?.userId ?? '',
    ts: NOW - ago * HOUR,
    body: { t: 'message', eventType: 'm.room.message', content: {} },
    local: false,
    failed: false,
  },
  ...fields,
});
const QUIZ = invite('quiz', 'Quiz night', ADA, {
  inviteReason: 'We need a fourth!',
  topic: 'Thursdays, teams of four.',
  avatarUrl: 'mxc://x.org/quiz',
});
const KITS = invite('kit', 'Kit Moreau', KIT, { isDirect: true, encrypted: true }, 2);
const ZOES = invite(
  'zoe',
  'Zoe’s garden',
  ZOE,
  { isSpace: true, avatarUrl: 'mxc://f.org/zoe' },
  30
);
const SIGNALS = invite('signals', 'Golden signals', WIN, { topic: 'Double your money today' }, 3);
const TIPS = invite('tips', 'Golden tips', WIN, {}, 100);

const pageOf = (view) => view.page.getByTestId('inbox-invites');
const row = (view, { roomId }) => pageOf(view).locator(`[data-invite="${roomId}"]`);
const waiting = (view) => pageOf(view).locator('[data-waiting] > *');
const fold = (view) => view.page.getByRole('button', { name: /^Spam/ });
/** What a row says, without the letter in the place of its picture. */
const text = async (locator) =>
  (await locator.innerText())
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(1);

/** The page from top to bottom: its headings with their numbers, and the names under them. */
const listed = (view) =>
  pageOf(view)
    .locator('section')
    .evaluateAll((sections) =>
      sections.map((section) => {
        const heading = section.querySelector('h2').innerText.split('\n').join(' ');
        const rows = [...section.querySelectorAll('[data-invite]')];
        return [heading, ...rows.map((one) => one.querySelector('[title]').textContent)];
      })
    );
const lists = (view, ...groups) => eventually(() => listed(view), groups, 'the page');

/** Opens the page from the list with these invitations; only Ada shares a room. */
const open = async (view, ...invitations) => {
  await view.page.getByTestId('home-invites').waitFor();
  await view.world('setBans', WIN.userId, [LEDGER]);
  for (const one of invitations) await view.world('addRoom', one);
  await view.page.getByTestId('home-invites').getByRole('link').click();
  await pageOf(view).waitFor();
  // Nobody answers to what has just come.
  await apart(view.page);
};

await mainViewSuite((check) => {
  check('all invitations stand on one page, filed by who sent them', {}, async (view) => {
    const { page } = view;
    await open(view, TIPS, ZOES, KITS, SIGNALS, QUIZ);
    await lists(
      view,
      ['From people you know 1', 'Quiz night'],
      ['From people you share no room with 2', 'Kit Moreau', 'Zoe’s garden'],
      ['Spam 2']
    );
    await page.getByRole('heading', { name: 'Invites', level: 1 }).waitFor();
    assert.deepEqual(await text(row(view, QUIZ)), [
      'Quiz night',
      'From Ada Quill · 02:00 PM',
      'We need a fourth!',
      'Thursdays, teams of four.',
      'Decline',
      'Accept',
    ]);
    assert.deepEqual((await text(row(view, KITS))).slice(0, 4), [
      'Kit Moreau',
      'Direct message',
      'Encrypted',
      '@kit:far.example · 01:00 PM',
    ]);
    assert.deepEqual((await text(row(view, ZOES))).slice(0, 4), [
      'Zoe’s garden',
      'Space',
      'From Zoe · Yesterday 09:00 AM',
      '@zoe:far.example',
    ]);
    // The address of someone known shows on hovering.
    assert.equal(await row(view, QUIZ).getByTitle(ADA.userId).count(), 1);

    await fold(view).click();
    await lists(
      view,
      ['From people you know 1', 'Quiz night'],
      ['From people you share no room with 2', 'Kit Moreau', 'Zoe’s garden'],
      ['Spam 2', 'Golden signals', 'Golden tips']
    );
    assert.equal(await fold(view).getAttribute('aria-expanded'), 'true');
    await fold(view).focus();
    await page.keyboard.press('Enter');
    await eventually(() => row(view, SIGNALS).count(), 0);
    // Nothing of it is asked for: one look at each sender, by the list itself.
    assert.deepEqual(await view.asked('user.rooms'), []);
  });

  check('a stranger’s pictures are not loaded', {}, async (view) => {
    const asked = [];
    view.page.on('request', (request) => asked.push(decodeURIComponent(request.url())));
    const known = invite('ada', 'Ada Quill', ADA, { isDirect: true });
    await open(view, QUIZ, known, KITS, ZOES, SIGNALS);
    await fold(view).click();
    await row(view, SIGNALS).waitFor();
    await view.page.waitForTimeout(300);
    const media = asked.filter((url) => /f\.org|spam/.test(url));
    assert.deepEqual(media, []);
    for (const one of [KITS, ZOES, SIGNALS]) {
      assert.equal(await row(view, one).locator('img').count(), 0);
    }
    // A chat with someone known has their name already: only the time stands there.
    assert.deepEqual((await text(row(view, known))).slice(-4, -2), ['Direct message', '02:00 PM']);
  });

  check('an accepted invitation opens, a declined one goes', {}, async (view) => {
    const { page } = view;
    await open(view, QUIZ, KITS);
    await view.world('hold', 'room.leave');
    await view.button('Decline: Kit Moreau').click();
    await eventually(() => view.button('Accept: Kit Moreau').isDisabled(), true);
    await view.button('Decline: Kit Moreau').click({ force: true });
    assert.equal(await row(view, KITS).count(), 1, 'it stays until the rooms no longer have it');
    await view.world('release', 'room.leave');
    await eventually(() => row(view, KITS).count(), 0);
    await view.askedFor('room.leave', { roomId: KITS.roomId });

    await view.world('refuse', 'room.join', 'You are banned from it');
    await apart(page);
    await view.button('Accept: Quiz night').click();
    await row(view, QUIZ).getByRole('alert').getByText('You are banned from it').waitFor();
    assert.equal(await view.button('Decline: Quiz night').isDisabled(), false);
    await view.world('allow', 'room.join');
    await apart(page);
    await view.button('Accept: Quiz night').click();
    await eventually(() => view.title.innerText(), 'Quiz night');
    assert.deepEqual((await view.asked('room.join')).at(-1), { idOrAlias: QUIZ.roomId, via: [] });
    await page.goBack();
    await pageOf(view).getByText('No invitations', { exact: true }).waitFor();
  });

  check('whoever went elsewhere while a room was joined stays there', {}, async (view) => {
    await open(view, QUIZ);
    await view.world('hold', 'room.join');
    await view.button('Accept: Quiz night').click();
    await view.openRoom('Attic');
    await eventually(() => view.title.innerText(), 'Attic');
    await view.world('release', 'room.join');
    await view.row('Quiz night').waitFor();
    await view.page.waitForTimeout(200);
    assert.equal(await view.title.innerText(), 'Attic');
  });

  check('all from strangers are declined at once, one after the other', {}, async (view) => {
    const { page } = view;
    await open(view, QUIZ, KITS, ZOES);
    // Never offered for people one knows.
    assert.equal(await page.getByRole('button', { name: /^Decline all/ }).count(), 1);
    await view.world('refuse', 'room.leave', 'Not now');
    const all = view.button('Decline all from people you share no room with');
    await all.click();
    await eventually(() => row(view, KITS).getByRole('alert').innerText(), 'Not now');
    await eventually(() => row(view, ZOES).getByRole('alert').innerText(), 'Not now');
    await view.world('allow', 'room.leave');
    await apart(page);
    await all.click();
    await lists(view, ['From people you know 1', 'Quiz night']);
    const kits = [{ roomId: KITS.roomId }, { roomId: ZOES.roomId }];
    assert.deepEqual(await view.asked('room.leave'), [...kits, ...kits]);
  });

  check('spam is declined folded, and blocked and reported open', {}, async (view) => {
    const { page } = view;
    await open(view, SIGNALS, TIPS);
    await lists(view, ['Spam 2']);
    assert.equal(await view.button('Block all').count(), 0);
    await fold(view).click();
    await view.button('Block all').click();
    await view.askedFor('user.ignore', { userIds: [WIN.userId] });
    await eventually(() => view.button('Block all').count(), 0);
    await apart(page);
    await view.button('Report all').click();
    await eventually(() => view.button('Report all').count(), 0);
    const reports = (await view.asked('raw.request')).filter(({ path }) => path.includes('report'));
    assert.deepEqual(
      reports,
      [SIGNALS, TIPS].map(({ roomId }) => ({
        method: 'POST',
        path: `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/report`,
        body: { reason: 'Spam Invite' },
      }))
    );
    // Neither declines them.
    await lists(view, ['Spam 2', 'Golden signals', 'Golden tips']);

    await fold(view).click();
    await view.world('refuse', 'room.leave', 'Not now');
    await apart(page);
    await view.button('Decline all spam').click();
    await pageOf(view).getByRole('alert').getByText('Not now').waitFor();
    await view.world('allow', 'room.leave');
    await apart(page);
    await view.button('Decline all spam').click();
    await pageOf(view).getByText('No invitations', { exact: true }).waitFor();
    await page.waitForTimeout(100);
  });

  check('Block all ignores everyone who sent spam, and nobody else', {}, async (view) => {
    const invite = (id, name, userId) =>
      view.world('addRoom', {
        roomId: `!${id}:example.org`,
        name,
        membership: 'invited',
        inviter: { userId },
      });
    const wren = '@wren:example.org';
    const odd = '@odd one:odd.example';
    await open(view);
    await invite('watch', 'Night Watch', '@ada:example.org');
    await invite('museum', 'Torture Museum', wren);
    await invite('tour', 'Torture Tour', wren);
    await invite('tales', 'Torture Tales', odd);
    await fold(view).click();

    const block = view.button('Block all');
    await view.world('refuse', 'user.ignore', 'Not now');
    await apart(view.page);
    await block.click();
    await pageOf(view).getByRole('alert').getByText('Not now').waitFor();
    await view.world('allow', 'user.ignore');
    await apart(view.page);
    await block.click();
    await eventually(
      async () => (await view.asked('user.ignore')).map(({ userIds }) => userIds.sort()),
      [
        [odd, wren],
        [odd, wren],
      ],
      'both senders, each once, and not the sender of the other invitation'
    );
    // Nobody is left to block; the invitations stay until they are declined.
    await block.waitFor({ state: 'detached' });
    await pageOf(view).getByText('Torture Tales', { exact: true }).waitFor();
    // More spam of someone already blocked brings nobody to block.
    await invite('trial', 'Torture Trial', wren);
    await pageOf(view).getByText('Torture Trial', { exact: true }).waitFor();
    assert.equal(await block.count(), 0);
    await view.button('Decline all spam').waitFor();
  });

  check('one invitation of spam', {}, async (view) => {
    await open(view, SIGNALS);
    await fold(view).click();
    await view.button('Block').waitFor();
    await view.button('Report').waitFor();
    await view.button('Decline all spam').waitFor();
    // The next visit begins with it folded.
    await view.link('Notifications').click();
    await view.page.getByTestId('home-invites').getByRole('link').click();
    await lists(view, ['Spam 1']);
  });

  check('one whose sender is not looked up yet waits, and none moves', {}, async (view) => {
    await view.page.getByTestId('home-invites').waitFor();
    await view.world('hide', KIT.userId);
    await open(view, QUIZ, KITS);
    await lists(view, ['From people you know 1', 'Quiz night']);
    assert.equal(await waiting(view).count(), 1);
    await view.world('lookUp', KIT.userId);
    const filed = [
      ['From people you know 1', 'Quiz night'],
      ['From people you share no room with 1', 'Kit Moreau'],
    ];
    await lists(view, ...filed);
    assert.equal(await waiting(view).count(), 0);

    // There is a room to share with Kit now; what is filed stays put.
    const members = [{ userId: KIT.userId }, { userId: ADA.userId }];
    await view.world('setMembers', LEDGER, members);
    await view.world('lookUp', KIT.userId);
    await view.page.waitForTimeout(200);
    assert.deepEqual(await listed(view), filed);
  });

  check('alone and not looked up, nobody says there is none', {}, async (view) => {
    await view.page.getByTestId('home-invites').waitFor();
    await view.world('hide', KIT.userId);
    await open(view, KITS);
    await eventually(() => waiting(view).count(), 1);
    assert.equal(await pageOf(view).getByText('No invitations').count(), 0);
    await view.world('forget', KITS.roomId);
    await pageOf(view).getByText('No invitations', { exact: true }).waitFor();
  });

  check('a long topic is cut and opens where it is', {}, async (view) => {
    const topic = 'A very long story of a very small room. '.repeat(12).trim();
    await open(view, { ...QUIZ, topic });
    const more = row(view, QUIZ).getByRole('button', { name: /^more/ });
    const before = (await row(view, QUIZ).boundingBox()).height;
    await more.click();
    assert.ok((await row(view, QUIZ).boundingBox()).height > before + 20);
    await row(view, QUIZ).getByRole('button', { name: /^less/ }).click();
    assert.equal((await row(view, QUIZ).boundingBox()).height, before);
  });

  const looks = {
    wide: {},
    narrow: { viewport: { width: 760, height: 900 } },
    phone: { viewport: { width: 390, height: 780 } },
  };
  Object.entries(looks).forEach(([name, screen]) => {
    check(`lines, headings and buttons keep their measure, ${name}`, { screen }, async (view) => {
      const { page } = view;
      await page.getByTestId('home-invites').waitFor({ state: 'attached' });
      await view.world('setBans', WIN.userId, [LEDGER]);
      for (const one of [TIPS, ZOES, KITS, SIGNALS, QUIZ]) await view.world('addRoom', one);
      await view.world('addAccount', {
        account: '@robin:other.example',
        displayName: 'Robin at work',
      });
      await page.goto(page.url().replace(/#.*/, `#${AT}`));
      await fold(view).click();
      await row(view, TIPS).waitFor();
      await page.mouse.move(5, 5);
      const headings = await pageOf(view)
        .locator('h2')
        .evaluateAll((all) =>
          all.map((heading) => {
            const box = heading.parentElement.getBoundingClientRect();
            const words = heading.querySelector('span').getBoundingClientRect();
            return {
              height: box.height,
              off: Math.round((words.top + words.bottom) / 2 - (box.top + box.bottom - 1) / 2),
              box: getComputedStyle(heading.querySelector('button') ?? heading).backgroundColor,
            };
          })
        );
      const none = 'rgba(0, 0, 0, 0)';
      assert.deepEqual(headings, Array(3).fill({ height: 57, off: 0, box: none }));
      assert.deepEqual(await tooNearLines(pageOf(view)), []);
      assert.deepEqual(await unevenButtons(page), []);
      if (name !== 'wide') {
        // On a narrow page the answers share a line, equally wide.
        const widths = await Promise.all(
          ['Decline: Kit Moreau', 'Accept: Kit Moreau', 'Block all', 'Report all'].map(
            async (one) => Math.round((await view.button(one).boundingBox()).width)
          )
        );
        assert.equal(widths[0], widths[1]);
        assert.equal(widths[2], widths[3]);
      }
      assert.equal(await page.getByTestId('page-account').count(), 1);
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
        false
      );
    });
  });

  // The page's notifications are written down, not shown.
  const told = (view) => view.page.evaluate(() => Reflect.get(window, 'told'));
  const note = (page) =>
    page.addInitScript(() => {
      const made = [];
      Reflect.set(window, 'told', made);
      class RecordedNotification {
        static permission = 'granted';

        constructor(title, { body }) {
          made.push(`${title}: ${body}`);
        }

        close = () => undefined;
      }
      Reflect.set(window, 'Notification', RecordedNotification);
    });
  const noting = { before: ({ page }) => note(page) };
  const ONE = 'Invitation: You have 1 new invitation request.';
  /** Whatever would tell of something once more has had the time to. */
  const toldOnly = async (view, ...expected) => {
    await eventually(() => told(view), expected, 'told');
    await view.page.waitForTimeout(1500);
    assert.deepEqual(await told(view), expected);
  };

  check(
    'an invitation is told of, also one that comes while the list of rooms is interrupted',
    { ...noting, world: [['addRoom', QUIZ]] },
    async (view) => {
      await view.page.getByTestId('home-invites').waitFor();
      // The one that was there is no news.
      await toldOnly(view);
      await view.world('addRoom', KITS);
      await toldOnly(view, ONE);
      await view.world('setRoomListLoaded', false);
      await view.page.waitForTimeout(300);
      await view.world('addRoom', ZOES);
      await view.page.waitForTimeout(300);
      await view.world('setRoomListLoaded', true);
      await toldOnly(view, ONE, ONE);
      // Drawn anew for another width, the page tells nothing again.
      await view.page.setViewportSize({ width: 390, height: 780 });
      await toldOnly(view, ONE, ONE);
    }
  );

  check(
    'an invitation that comes as another is accepted is told of',
    { ...noting, world: [['addRoom', QUIZ]] },
    async (view) => {
      await view.page.getByTestId('home-invites').waitFor();
      await toldOnly(view);
      await view.page.evaluate(
        ([accepted, next]) => {
          window.world.change(accepted.roomId, { membership: 'joined' });
          window.world.addRoom(next);
        },
        [QUIZ, KITS]
      );
      await toldOnly(view, ONE);
    }
  );

  check(
    'the invitations of the first list of rooms are no news',
    { ...noting, world: [['setRoomListLoaded', false]] },
    async (view) => {
      await view.page.getByTestId('home-invites').waitFor();
      await view.world('addRoom', QUIZ);
      await view.page.waitForTimeout(300);
      await view.world('setRoomListLoaded', true);
      await toldOnly(view);
      await view.world('addRoom', KITS);
      await toldOnly(view, ONE);
    }
  );

  check(
    'one that went and came again is news, one a list that starts again has late is not',
    { ...noting, world: [['addRoom', QUIZ]] },
    async (view) => {
      await view.page.getByTestId('home-invites').waitFor();
      await toldOnly(view);
      await view.world('setRoomListLoaded', false);
      await view.world('forget', QUIZ.roomId);
      await view.page.waitForTimeout(300);
      await view.world('setRoomListLoaded', true);
      await view.page.waitForTimeout(300);
      await view.world('addRoom', QUIZ);
      await toldOnly(view);
      await view.world('forget', QUIZ.roomId);
      await view.page.waitForTimeout(300);
      await view.world('addRoom', QUIZ);
      await toldOnly(view, ONE);
      // Also when it was told of a moment before.
      await view.page.waitForTimeout(5000);
      await view.world('forget', QUIZ.roomId);
      await view.page.waitForTimeout(300);
      await view.world('addRoom', QUIZ);
      await toldOnly(view, ONE, ONE);
    }
  );

  check('invitations that come together are told of together', noting, async (view) => {
    await view.page.getByTestId('home-invites').waitFor();
    await toldOnly(view);
    await view.page.evaluate(
      (all) => all.forEach((one) => window.world.addRoom(one)),
      [QUIZ, KITS]
    );
    await toldOnly(view, 'Invitation: You have 2 new invitation requests.');
  });

  check('of two tabs one tells of an invitation, however late the other', noting, async (view) => {
    const { page, context } = view;
    const other = await context.newPage();
    await note(other);
    await other.addInitScript(() => {
      Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' });
      document.hasFocus = () => false;
    });
    await other.goto(page.url());
    await page.bringToFront();
    const add = (tab, ...all) =>
      tab.evaluate((rooms) => rooms.forEach((one) => window.world.addRoom(one)), all);
    const everywhere = async () => [
      ...(await told(view)),
      ...(await other.evaluate(() => Reflect.get(window, 'told'))),
    ];
    for (const tab of [page, other]) await tab.getByTestId('home-invites').waitFor();
    await page.waitForTimeout(1500);
    // The tab in front hears of one after the other, the hidden one of both at once.
    await add(page, QUIZ);
    await page.waitForTimeout(400);
    await add(page, KITS);
    await add(other, QUIZ, KITS);
    await eventually(everywhere, [ONE, ONE], 'told');
    await page.waitForTimeout(2500);
    assert.deepEqual(await everywhere(), [ONE, ONE]);
    // The hidden one hears of the next long after.
    await add(page, ZOES);
    await eventually(everywhere, [ONE, ONE, ONE], 'told');
    await page.waitForTimeout(6000);
    await add(other, ZOES);
    await page.waitForTimeout(2500);
    assert.deepEqual(await everywhere(), [ONE, ONE, ONE]);
    await other.close();
  });

  check('on a phone the arrow leads to the list', { phone: true, at: AT }, async (view) => {
    await pageOf(view).getByText('No invitations', { exact: true }).waitFor();
    await view.button('Back').click();
    await view.sees(view.page.getByTestId('home-invites'), 'the list is in front');
  });

  check(
    'an old address with a filter leads here too',
    { at: '/inbox/invites/?filter=spam' },
    async (view) => {
      await view.world('addRoom', QUIZ);
      await lists(view, ['From people you know 1', 'Quiz night']);
    }
  );

  check('a double press answers one invitation, and nothing below it', { at: AT }, async (view) => {
    const { page } = view;
    const names = ['Ash', 'Birch', 'Cedar', 'Elm', 'Fir'];
    const [ash, birch, cedar, elm, fir] = names.map((name, index) =>
      invite(name.toLowerCase(), name, KIT, {}, index + 1)
    );
    for (const one of [ash, birch, cedar, elm, fir]) await view.world('addRoom', one);
    await lists(view, ['From people you share no room with 5', ...names]);
    await pressTwice(page, view.button('Decline: Ash'));
    await lists(view, ['From people you share no room with 4', ...names.slice(1)]);
    // The page stands still once the row is gone, and is told of the second press then.
    await pressTwice(page, view.button('Decline: Birch'), { still: ['[data-invite]', 'Birch'] });
    await lists(view, ['From people you share no room with 3', ...names.slice(2)]);
    assert.deepEqual(
      await view.asked('room.leave'),
      [ash, birch].map(({ roomId }) => ({ roomId }))
    );
    await pressTwice(page, view.button('Accept: Cedar'));
    await eventually(() => view.title.innerText(), 'Cedar');
    await page.goBack();
    await lists(view, ['From people you share no room with 2', 'Elm', 'Fir']);
    assert.equal((await view.asked('room.join')).length, 1);
    // A press that is meant counts.
    await apart(page);
    await view.button('Decline: Elm').click();
    await lists(view, ['From people you share no room with 1', 'Fir']);
  });

  // Where the page is narrow, Report all takes the place of Block all.
  const narrow = { screen: { viewport: { width: 390, height: 780 } } };
  check('a double press on Block all reports nobody', narrow, async (view) => {
    const { page } = view;
    await open(view, SIGNALS, TIPS);
    await fold(view).click();
    await pressTwice(page, view.button('Block all'));
    await eventually(() => view.button('Block all').count(), 0);
    const reports = async () =>
      (await view.asked('raw.request')).filter(({ path }) => path.includes('report')).length;
    assert.equal(await reports(), 0);
    await apart(page);
    await view.button('Report all').click();
    await eventually(reports, 2);
  });
});
