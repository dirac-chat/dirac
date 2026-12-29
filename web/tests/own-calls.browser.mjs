// Dirac's own calls in the whole app on the mock backend, on a phone upright
// and on its side, with a stand-in for the app's native part and the pictures
// it shows under the page (`support/ownCallShell.mjs`).
import assert from 'node:assert/strict';
import {
  ADA,
  ADA_CHAT,
  BRAM,
  DECK,
  DOV,
  HARBOR,
  callSuite,
  eventually,
} from './support/callView.mjs';
import { OwnShell, playOwnShell } from './support/ownCallShell.mjs';

const CLEO = '@cleo:example.org';
const EVERYBODY = ['me', ADA, BRAM, CLEO, DOV];
const PICTURE = '255,0,255';
const SCREEN = '0,0,255';

const upright = {
  file: 'own-calls',
  at: `/home/${DECK}/`,
  phone: true,
  settings: { mediaAutoLoad: 'always', mediaAutoLoadDecided: true },
  first: ({ context }) => context.addInitScript(playOwnShell),
};
const sideways = { ...upright, screen: { viewport: { width: 800, height: 360 } } };
/** A window of an iPad Pro 13 on its side, which has room for a call's chat beside it. */
const IPAD = { width: 1376, height: 1032 };
const onIpad = (width, height = IPAD.height) => ({
  ...upright,
  screen: { viewport: { width, height }, screen: IPAD },
});
/** An iPad mini on its side: with the keyboard up it has the least room of all. */
const MINI = { width: 1133, height: 744 };

/** The call as a person has it: its tiles, its buttons and what lies under it. */
class OwnCallView {
  constructor(view, call) {
    this.view = view;
    this.page = view.page;
    this.call = call;
    this.shell = new OwnShell(view);
    this.stage = view.page.getByTestId('call-stage');
    this.notice = this.page.getByText('Reconnecting to the call…', { exact: true });
  }

  tile(user) {
    return this.page.locator(`[data-call-tile^="${user}"]`);
  }

  /** Joins the call of the voice room, with these people in it. */
  async join(people = ['me'], does = {}) {
    await this.shell.set({ there: people, does0: does });
    await this.view.button('Join').click();
    await eventually(() => this.tiles().then((all) => all.length), people.length, 'everybody');
  }

  /** Whose tiles there are, in their order on the screen: from the top, and from the left. */
  tiles() {
    return this.stage.evaluateAll(([stage]) =>
      stage
        ? Array.from(stage.querySelectorAll('[data-call-tile]'), (tile) => {
            const { left, top, width, height } = tile.getBoundingClientRect();
            return { who: tile.dataset.callTile.split('|')[0], left, top, width, height };
          })
            .sort((a, b) => Math.round(a.top - b.top) || a.left - b.left)
            .map((tile) => tile)
        : []
    );
  }

  names() {
    return this.tiles().then((all) => all.map(({ who }) => who));
  }

  /** Marks every tile's element, and says later which are still the same. */
  mark() {
    return this.stage.evaluate((stage) => {
      stage.querySelectorAll('[data-call-tile]').forEach((tile) => {
        tile.marked = true;
      });
    });
  }

  unmarked() {
    return this.stage.evaluate((stage) =>
      Array.from(stage.querySelectorAll('[data-call-tile]'))
        .filter((tile) => !tile.marked)
        .map((tile) => tile.dataset.callTile.split('|')[0])
    );
  }

  /** Whether the picture of a tile is seen, all through the page. */
  async pictured(user, color = PICTURE) {
    const { x, y, width, height } = await this.tile(user).boundingBox();
    // Beside the middle, where nothing of the page lies over it.
    const [seen] = await this.shell.colorsAt([[x + width * 0.5, y + height * 0.3]]);
    return seen === color;
  }

  /** What the page said of its pictures is where its tiles are. */
  async placed() {
    const tiles = await this.tiles();
    const { tiles: pictures } = await this.shell.read('placed');
    pictures.forEach(({ id, x, y, w, h }) => {
      const who = id === 'me' ? '@robin' : id.split('|')[0].replace(/^camera:/, '');
      const tile = tiles.find((one) => one.who.startsWith(who));
      assert.ok(tile, `a tile for ${id}`);
      [
        [x, tile.left],
        [y, tile.top],
        [w, tile.width],
        [h, tile.height],
      ].forEach(([said, is]) => assert.ok(Math.abs(said - is) < 1, `${id}: ${said}, not ${is}`));
    });
    return pictures.map(({ id }) => id.split('|')[0]);
  }

  async options(name) {
    await this.view.button('Call options').click();
    if (name) await this.view.page.getByRole('button', { name, exact: true }).click();
  }
}

/** Opens the app in the voice room and gives each check the call it is about. */
const ownSuite = (define) =>
  callSuite((check) =>
    define((name, options, run) =>
      check(name, options, async (view, call) => {
        if (options.at === upright.at) await view.button('Join').waitFor();
        await run(new OwnCallView(view, call), view);
      })
    )
  );

const BUTTONS = [
  'Mute Microphone',
  'Turn Off Sound',
  'Turn On Camera',
  'Open Chat',
  'Call options',
  'End',
];

await ownSuite((check) => {
  for (const [how, options] of Object.entries({ upright, sideways })) {
    check(
      `${how}: a call of five has everybody and every button on the page`,
      options,
      async (own, view) => {
        await own.join(EVERYBODY);
        const { width, height } = view.page.viewportSize();
        for (const name of BUTTONS) {
          const button = view.button(name).first();
          await view.sees(button);
          const box = await button.boundingBox();
          assert.ok(box.x >= 0 && box.x + box.width <= width, `${name} is on the page`);
          assert.ok(box.y >= 0 && box.y + box.height <= height, `${name} is on the page`);
          assert.equal(await view.button(name).count(), 1, `one ${name}`);
        }
        const tiles = await own.tiles();
        assert.deepEqual(
          tiles.map(({ who }) => who),
          ['@robin:example.org', ...EVERYBODY.slice(1)],
          'whoever came first is at the front'
        );
        tiles.forEach(({ left, top, width: w, height: h }) => {
          assert.ok(left >= 0 && top >= 0 && left + w <= width && top + h <= height, 'in sight');
          assert.ok(Math.min(w, h) >= 96, 'large enough for a face');
        });
        await view.button('End').click();
        await view.button('Join').waitFor();
        assert.deepEqual(
          (await own.shell.asked()).map(({ what }) => what),
          ['hangUp']
        );
        await eventually(
          async () => (await own.shell.read('told')).at(-1)?.ended !== undefined,
          true
        );
      }
    );

    check(
      `${how}: the pictures lie in their tiles, and nothing else of the page opens`,
      options,
      async (own, view) => {
        const background = () =>
          own.shell.colorsAt([
            [4, 200],
            [200, 4],
          ]);
        const before = await background();
        await own.join(EVERYBODY, { [ADA]: { camera: true }, [DOV]: { camera: true } });
        await eventually(() => own.placed(), [`camera:${ADA}`, `camera:${DOV}`], 'two pictures');
        await eventually(() => own.pictured(ADA), true, 'a picture is seen');
        assert.equal(await own.pictured(BRAM), false, 'nobody else has one');
        // A picture comes to the tile that was there.
        await own.mark();
        await own.shell.does('does', BRAM, { camera: true });
        await eventually(() => own.pictured(BRAM), true, 'another comes');
        assert.deepEqual(await own.unmarked(), []);
        if (options === upright)
          assert.deepEqual(await background(), before, 'the page keeps its colors');
        await own.shell.does('does', BRAM, { camera: false });
        await eventually(() => own.pictured(BRAM), false, 'and goes');
        await view.button('End').click();
        await view.button('Join').waitFor();
        assert.equal((await own.shell.read('placed')).stage, undefined, 'no opening is left');
        if (options === upright)
          assert.deepEqual(await background(), before, 'nor any color changed');
      }
    );
  }

  check(
    'the keyboard for the chat moves no button of the call',
    onIpad(IPAD.width),
    async (own, view) => {
      await own.join(['me', ADA], { [ADA]: { camera: true } });
      await view.button('Open Chat').first().click();
      const end = view.button('End').first();
      const row = () =>
        end.evaluate((one) =>
          Array.from(one.parentElement.querySelectorAll('button'), (button) =>
            Math.round(button.getBoundingClientRect().left)
          )
        );
      const mine = async () => (await own.tiles()).find(({ who }) => who.startsWith('@robin'));
      await eventually(async () => (await mine()).width < 200, true, 'the chat is beside the call');
      const before = { row: await row(), small: await mine() };
      assert.equal(new Set(before.row).size, before.row.length, 'the buttons stand in a row');
      // As `pageStaysPut.ts` has it: an on-screen keyboard on the page as high as it is.
      const cover = 460;
      await view.page.evaluate(
        (px) => document.documentElement.style.setProperty('--keyboard-cover', `${px}px`),
        cover
      );
      const above = IPAD.height - cover;
      await eventually(
        async () => (await end.boundingBox()).y + 40 <= above,
        true,
        'the buttons are above the keyboard'
      );
      assert.deepEqual(await row(), before.row, 'and where they were otherwise');
      const small = await mine();
      assert.deepEqual([small.width, small.height], [before.small.width, before.small.height]);
      assert.ok(small.top >= 0 && small.top + small.height <= above, 'and in sight');
      await eventually(() => own.placed(), [`camera:${ADA}`], 'the picture follows its tile');
    }
  );

  check(
    'a small iPad shows both of a call above the keyboard',
    { ...upright, screen: { viewport: MINI, screen: MINI } },
    async (own, view) => {
      await own.join(['me', ADA], { [ADA]: { camera: true } });
      await view.page.evaluate(() =>
        document.documentElement.style.setProperty('--keyboard-cover', '390px')
      );
      // The chat opened with the keyboard up already.
      await view.button('Open Chat').first().click();
      const inStage = async () => {
        const stage = await own.stage.boundingBox();
        const { left, top, width, height } = (await own.tiles()).find(({ who }) =>
          who.startsWith('@robin')
        );
        return (
          left >= stage.x &&
          top >= stage.y &&
          left + width <= stage.x + stage.width &&
          top + height <= stage.y + stage.height
        );
      };
      await eventually(inStage, true, "one's own picture is whole");
      const box = await view.button('End').first().boundingBox();
      assert.ok(box.y + box.height <= MINI.height - 390, 'the buttons are above the keyboard');
      // The keyboard goes: upright, as the stage then is.
      await view.page.evaluate(() =>
        document.documentElement.style.setProperty('--keyboard-cover', '0px')
      );
      await eventually(
        async () => {
          const { width, height } = (await own.tiles()).find(({ who }) => who.startsWith('@robin'));
          return height > width;
        },
        true,
        'and as it would be without the keyboard'
      );
    }
  );

  // Beside another app, and one that is low, as a window of iPadOS can be.
  for (const [width, height] of [
    [375, IPAD.height],
    [683, IPAD.height],
    [981, IPAD.height],
    [900, 400],
  ]) {
    check(
      `a window of ${width} by ${height} has the whole call`,
      onIpad(width, height),
      async (own, view) => {
        await own.join(EVERYBODY, { [ADA]: { camera: true } });
        for (const name of BUTTONS) {
          const box = await view.button(name).first().boundingBox();
          assert.ok(box.x >= 0 && box.x + box.width <= width, `${name} is on the page`);
          assert.ok(box.y >= 0 && box.y + box.height <= height, `${name} is on the page`);
        }
        (await own.tiles()).forEach((tile) => {
          assert.ok(tile.left >= 0 && tile.left + tile.width <= width, 'in sight');
          assert.ok(Math.min(tile.width, tile.height) >= 96, 'large enough for a face');
        });
        // Dragged to another width, everybody keeps their tile, and the picture goes with it.
        await own.mark();
        await view.page.setViewportSize({ width: width + 60, height });
        await eventually(() => own.placed(), [`camera:${ADA}`], 'the picture follows');
        assert.deepEqual(await own.unmarked(), []);
      }
    );
  }

  check('another theme is all around the pictures, which stay', upright, async (own, view) => {
    const around = async () => {
      const { x, y } = await own.stage.boundingBox();
      return own.shell.colorsAt([
        [4, 4],
        [2, y + 100],
        [x + 100, y - 2],
      ]);
    };
    await view.page.emulateMedia({ colorScheme: 'light' });
    await own.join(EVERYBODY, { [ADA]: { camera: true } });
    await eventually(() => own.pictured(ADA), true);
    const light = await around();
    await own.shell.set({ ends: 0 });
    await view.page.emulateMedia({ colorScheme: 'dark' });
    await eventually(async () => (await around()).some((color, n) => color === light[n]), false);
    assert.equal(await own.pictured(ADA), true);
    await view.page.emulateMedia({ colorScheme: 'light' });
    await eventually(around, light);
    assert.equal(await own.pictured(ADA), true);
    assert.equal(await own.shell.read('ends'), 0, 'no picture was taken down');
  });

  check('nobody moves for speaking, a camera or a lost connection', upright, async (own, view) => {
    await own.join(EVERYBODY, { [ADA]: { camera: true } });
    const before = await own.tiles();
    await eventually(() => own.pictured(ADA), true);
    await own.mark();
    await own.shell.does('does', DOV, { speaks: true });
    await own.shell.does('does', CLEO, { camera: true, microphone: false });
    await own.tile(CLEO).getByRole('button', { name: 'Cleo Marsh, microphone off' }).waitFor();
    // Back within a second: nothing is said.
    await own.shell.does('change', { reconnecting: true });
    await view.page.waitForTimeout(400);
    await own.shell.does('change', { reconnecting: false });
    await view.page.waitForTimeout(900);
    assert.equal(await own.notice.count(), 0, 'a short loss is not told');
    await own.shell.does('change', { reconnecting: true });
    await own.notice.waitFor();
    assert.deepEqual(await own.tiles(), before, 'everybody is where they were');
    assert.equal(await own.pictured(ADA), true, 'with their last picture');
    await own.shell.does('change', { reconnecting: false });
    await eventually(() => own.notice.count(), 0);
    // The same where only what the user has on gets nowhere, and from the one into the other.
    await own.shell.does('change', { keptBack: true });
    await view.page.waitForTimeout(400);
    await own.shell.does('change', { keptBack: false });
    await view.page.waitForTimeout(900);
    assert.equal(await own.notice.count(), 0, 'a short one is not told');
    await own.shell.does('change', { keptBack: true });
    await own.notice.waitFor();
    assert.equal(await own.pictured(ADA), true, 'with their last picture');
    await own.shell.does('change', { keptBack: false, reconnecting: true });
    assert.equal(await own.notice.count(), 1, 'it stays');
    await own.shell.does('change', { reconnecting: false });
    await eventually(() => own.notice.count(), 0);
    assert.deepEqual(await own.tiles(), before);
    assert.deepEqual(await own.unmarked(), []);
  });

  check('who comes takes the last place, and who goes leaves the order', upright, async (own) => {
    await own.join(['me', ADA, BRAM]);
    await own.mark();
    await own.shell.does('people', ['me', ADA, BRAM, CLEO]);
    await eventually(() => own.names(), ['@robin:example.org', ADA, BRAM, CLEO]);
    assert.deepEqual(await own.unmarked(), [CLEO]);
    await own.shell.does('people', ['me', BRAM, CLEO]);
    await eventually(() => own.names(), ['@robin:example.org', BRAM, CLEO]);
    assert.deepEqual(await own.unmarked(), [CLEO]);
  });

  check(
    'a call of two is the other one, with oneself in the corner',
    upright,
    async (own, view) => {
      await own.join(['me', ADA], { [ADA]: { camera: true } });
      const stage = await own.stage.boundingBox();
      const of = async (user) => (await own.tiles()).find(({ who }) => who === user);
      assert.deepEqual((await of(ADA)).width, stage.width);
      await view.button('Turn On Camera').click();
      await eventually(() => own.pictured('@robin'), true, 'one sees oneself');
      assert.equal((await of('@robin:example.org')).width, 112);
      await own.tile('@robin').getByRole('button', { name: 'Flip Camera' }).click();
      const asked = await own.shell.asked();
      assert.deepEqual(asked, [{ what: 'camera', on: true }, { what: 'flip' }]);
      assert.deepEqual(
        (await own.shell.read('placed')).tiles.map(({ id }) => id).at(-1),
        'me',
        'on top'
      );
      await own.shell.does('does', ADA, { camera: false });
      await eventually(() => own.pictured(ADA), false);
      assert.equal(await own.pictured('@robin'), true, 'also over somebody without a picture');
      // Turned, the pictures go along: none is taken down.
      await own.shell.does('does', ADA, { camera: true });
      await own.shell.set({ ends: 0 });
      await view.page.setViewportSize({ width: 800, height: 360 });
      await eventually(() => own.pictured(ADA), true);
      await own.placed();
      assert.equal(await own.shell.read('ends'), 0);
    }
  );

  check('more people than fit are scrolled to, with their pictures', upright, async (own) => {
    const many = Array.from({ length: 40 }, (_, index) => `@guest-${index + 1}:example.org`);
    const all = Object.fromEntries(many.map((one) => [one, { camera: true }]));
    await own.join(['me', ...many], all);
    await own.placed();
    await own.stage.evaluate((stage) => {
      // eslint-disable-next-line no-param-reassign
      stage.scrollTop = 300;
    });
    await eventually(async () => {
      const { stage, tiles } = await own.shell.read('placed');
      return tiles[0].y < stage.y;
    }, true);
    await own.placed();
  });

  check('a shared screen has the most room, and all of it is seen', upright, async (own) => {
    await own.join(EVERYBODY);
    await own.shell.does('does', BRAM, { share: true });
    await eventually(
      () => own.names(),
      [`share:${BRAM}`, '@robin:example.org', ...EVERYBODY.slice(1)]
    );
    const { tiles } = await own.shell.read('placed');
    assert.deepEqual(
      tiles.map(({ whole }) => whole),
      [true]
    );
    await eventually(() => own.pictured(`share:${BRAM}`, SCREEN), true);
    await own.shell.does('does', BRAM, { share: false });
    await eventually(() => own.names(), ['@robin:example.org', ...EVERYBODY.slice(1)]);
  });

  check('a hand hides no name beside a shared screen', sideways, async (own) => {
    const muted = { microphone: false, hand: Date.now() };
    await own.join(EVERYBODY, { [BRAM]: muted });
    await own.shell.does('does', ADA, { share: true });
    await own.tile(`share:${ADA}`).waitFor();
    const tile = own.tile(BRAM);
    const hand = await tile.getByText('✋').locator('..').boundingBox();
    const name = await tile.getByText('Bram').last().locator('..').boundingBox();
    assert.ok(hand.y + hand.height <= name.y, `${hand.y + hand.height} over ${name.y}`);
  });

  check('somebody is muted, or turned down, for oneself alone', upright, async (own, view) => {
    await own.join(['me', ADA, BRAM]);
    await own.tile(ADA).getByRole('button').click();
    await view.page.getByText('Ada Quill', { exact: true }).last().waitFor();
    await view.page.getByRole('switch', { name: 'Mute Only for Me' }).click();
    await view.page.getByRole('slider', { name: 'Participant Volume' }).press('ArrowLeft');
    await eventually(
      () => own.shell.asked(),
      [
        { what: 'hear', person: `${ADA}|LAPTOP`, on: false, volume: 1 },
        { what: 'hear', person: `${ADA}|LAPTOP`, on: false, volume: 0.9 },
      ]
    );
  });

  for (const [how, options] of Object.entries({ upright, sideways })) {
    check(`${how}: a finger finds every reaction`, options, async (own, view) => {
      await own.join(['me', ADA]);
      await own.options();
      for (const name of ['Raise My Hand', '👍', '🐱', 'Show more reactions']) {
        const button = view.page.getByRole('button', { name, exact: true });
        await view.sees(button);
        const { x, width, height } = await button.boundingBox();
        assert.ok(Math.min(width, height) >= 40, `${name}: ${width} by ${height}`);
        assert.ok(x >= 0 && x + width <= view.page.viewportSize().width, `${name} is on the page`);
      }
    });
  }

  check('a hand, reactions and the spotlight', upright, async (own, view) => {
    await own.join(['me', ADA, BRAM]);
    await own.options('Raise My Hand');
    await own.tile('@robin').getByRole('img', { name: 'Robin Vale, hand raised' }).waitFor();
    await own.options('Lower My Hand');
    await own.options('Show more reactions');
    await view.page.getByRole('button', { name: '🚀', exact: true }).click();
    await own.tile('@robin').getByText('🚀', { exact: true }).waitFor();
    await own.shell.does('react', ADA, '👏');
    await own.tile(ADA).getByText('👏', { exact: true }).waitFor();
    assert.deepEqual(await own.shell.asked(), [
      { what: 'hand', on: true },
      { what: 'hand', on: false },
      { what: 'react', emoji: '🚀', name: 'rocket' },
    ]);
    await eventually(() => own.tile(ADA).getByText('👏').count(), 0, 'it goes by itself');

    await own.options('Spotlight View');
    await eventually(async () => (await own.names())[0], ADA, 'somebody else is large');
    await own.shell.does('does', BRAM, { speaks: true });
    await eventually(async () => (await own.names())[0], BRAM, 'whoever speaks is');
    await own.shell.does('does', BRAM, { speaks: false });
    await view.page.waitForTimeout(1_200);
    assert.equal((await own.names())[0], BRAM, 'until somebody else does');
    await own.options('Grid View');
    await eventually(() => own.names(), ['@robin:example.org', ADA, BRAM]);
  });

  check('the settings change the screen and are kept', upright, async (own, view) => {
    await own.join(['me', ADA, BRAM], { [ADA]: { hand: 1 } });
    await own.options('Call Settings');
    await view.page.getByText('All settings except volume sync across your devices.').waitFor();
    await view.page.getByRole('switch', { name: 'Show My Tile' }).click();
    await view.page.getByRole('switch', { name: 'Show Emoji Reactions' }).click();
    assert.equal((await own.shell.read('starts'))[0].blur, false, 'off unless it is chosen');
    await own.shell.asked();
    await view.page.getByRole('switch', { name: 'Blur My Background' }).click();
    await eventually(() => own.shell.asked(), [{ what: 'blur', on: true }]);
    await view.page.getByRole('switch', { name: 'Show Wait Times' }).click();
    await view.page.getByRole('slider', { name: 'Sound Effects Volume' }).press('ArrowRight');
    await view.page.keyboard.press('Escape');
    await eventually(() => own.names(), [ADA, BRAM]);
    await own
      .tile(ADA)
      .getByText(/^\d+:\d\d$/)
      .waitFor();
    await own.shell.does('react', BRAM, '👏');
    await view.page.waitForTimeout(200);
    assert.equal(await own.tile(BRAM).getByText('👏').count(), 0);
    const kept = await view.page.evaluate(() => JSON.parse(localStorage.getItem('settings')));
    assert.deepEqual(
      [
        kept.callOwnTile,
        kept.callReactions,
        kept.callWaitTimes,
        kept.callSoundsVolume,
        kept.callBlur,
      ],
      [false, false, true, 60, true]
    );
    // Alone, one still sees oneself.
    await own.shell.does('people', ['me']);
    await eventually(() => own.names(), ['@robin:example.org']);
  });

  check(
    'devices: a refusal is told, and a phone call holds all of them',
    upright,
    async (own, view) => {
      await own.join(['me', ADA]);
      await own.shell.set({ refuses: { camera: 'blocked' } });
      await view.button('Turn On Camera').click();
      await view.page
        .getByRole('button', { name: /Dismiss|OK|Close/ })
        .first()
        .waitFor();
      await view.sees(view.button('Turn On Camera'));
      await own.shell.set({ refuses: {} });
      await view.button('Turn On Camera').click();
      await view.button('Turn Off Camera').waitFor();

      await own.shell.does('phoneCall', true);
      await view.page.getByTestId('held-call').waitFor();
      for (const name of ['Unmute Microphone', 'Turn On Sound', 'Turn On Camera']) {
        assert.equal(await view.button(name).isDisabled(), true, `${name} waits`);
      }
      await eventually(
        async () => {
          const { held, muted, camera } = (await own.shell.read('told')).at(-1);
          return { held, muted, camera };
        },
        { held: true, muted: false, camera: true }
      );
      await own.shell.does('phoneCall', false);
      await view.button('Turn Off Camera').waitFor();
      await view.button('Mute Microphone').waitFor();
      await eventually(() => view.page.getByTestId('held-call').count(), 0);
    }
  );

  check(
    'a call that does not come about is tried again, then left to the user',
    upright,
    async (own, view) => {
      const no = { code: 'network', message: 'No way' };
      await own.shell.set({ fails: [no, no, no] });
      await view.button('Join').click();
      await view.page.getByText('Couldn’t connect. Retrying…', { exact: true }).waitFor();
      await view.page.getByText('Call failed after 3 attempts', { exact: true }).waitFor();
      assert.equal(await view.button('End').count(), 0);
      await view.button('Retry').click();
      await eventually(() => own.tiles().then((all) => all.length), 1, 'the fourth try');
      const starts = await own.shell.read('starts');
      assert.equal(starts.length, 4);
      assert.equal(
        new Set(starts.map(({ call }) => call)).size,
        4,
        'each try has a name of its own'
      );
      assert.deepEqual(starts[0].begin, { video: false, ring: 'notification' });
      // The connection the backend had goes for good.
      await own.shell.does('end', 'network', 'gone');
      await view.button('Join').waitFor();
      await view.page
        .getByText(/You were disconnected from the call/)
        .first()
        .waitFor();
    }
  );

  check('a call that is refused for good is not tried again', upright, async (own, view) => {
    await own.shell.set({ fails: [{ code: 'not_found', message: 'no such room' }] });
    await view.button('Join').click();
    await eventually(async () => (await own.shell.read('starts')).length, 1);
    await view.page.waitForTimeout(1_500);
    assert.equal((await own.shell.read('starts')).length, 1);
    assert.equal(await view.button('End').count(), 0);
  });

  check('a call right after another waits for that one to end', upright, async (own, view) => {
    await own.shell.set({ fails: [{ code: 'conflict', message: 'elsewhere' }] });
    await view.button('Join').click();
    await eventually(async () => (await own.shell.read('starts')).length, 2, 'it is tried again');
    await view.button('End').waitFor();
  });

  const inAda = { ...upright, at: `/home/${ADA_CHAT}/` };
  const goes = (view, room) =>
    view.page.evaluate((id) => {
      window.location.hash = `/home/${id}/`;
    }, room);
  check('a direct call rings until somebody comes', inAda, async (own, view) => {
    const started = async () => (await own.call.tones()).started;
    const goesOn = async (what) => {
      const before = await started();
      await eventually(async () => (await started()) > before, true, what);
    };
    await view.page.getByTestId('room-call').click();
    const rung = own.tile('called');
    await rung.getByText('Ringing…', { exact: true }).waitFor();
    await rung.getByRole('img', { name: 'Ada Quill, ringing', exact: true }).waitFor();
    assert.equal((await own.shell.read('starts'))[0].begin.ring, 'ring');
    await goesOn('it sounds');
    await goes(view, HARBOR);
    await eventually(() => own.stage.count(), 0);
    await goesOn('it sounds in other rooms');
    await goes(view, ADA_CHAT);
    await rung.waitFor();
    await own.mark();
    await own.shell.does('people', ['me', ADA]);
    await own.tile(ADA).waitFor();
    assert.deepEqual(await own.unmarked(), [], 'the tile became theirs');
    assert.equal(await view.page.getByText('Ringing…').count(), 0);
    await view.page.waitForTimeout(300);
    const quiet = await started();
    await view.page.waitForTimeout(3_500);
    assert.equal(await started(), quiet, 'silent once they are there');
    // Gone again, they are not rung again.
    await own.shell.does('people', ['me']);
    await eventually(() => own.names(), ['@robin:example.org']);
    await eventually(started, quiet + 1, 'heard as they go');
  });

  check('it does not say that it rings while no ring is out', inAda, async (own, view) => {
    await own.shell.set({ unsent: true });
    await view.page.getByTestId('room-call').click();
    const called = own.tile('called');
    await called.getByRole('img', { name: 'Ada Quill', exact: true }).waitFor();
    assert.equal(await view.page.getByText('Ringing…').count(), 0);
    const { started } = await own.call.tones();
    await view.page.waitForTimeout(3_500);
    assert.equal((await own.call.tones()).started, started, 'silent');
    await own.mark();
    await own.shell.does('change', { ringing: true });
    await called.getByText('Ringing…', { exact: true }).waitFor();
    assert.deepEqual(await own.unmarked(), []);
    await eventually(async () => (await own.call.tones()).started > started, true, 'it sounds');
    await own.shell.does('change', { reconnecting: true });
    await view.page.getByText('Ringing…').waitFor({ state: 'detached' });
    await own.shell.does('change', { reconnecting: false });
    await called.getByText('Ringing…', { exact: true }).waitFor();
    await own.shell.does('change', { keptBack: true });
    await own.notice.waitFor();
    assert.equal(await called.getByText('Ringing…', { exact: true }).count(), 1, 'it rings on');
    await own.shell.does('change', { keptBack: false });
    await own.shell.does('change', { ringing: false });
    await view.page.getByText('Ringing…').waitFor({ state: 'detached' });
    await called.waitFor();
  });

  check(
    'a background to be blurred is so from the first picture on',
    upright,
    async (own, view) => {
      await view.page.evaluate(() => {
        const kept = JSON.parse(localStorage.getItem('settings') ?? '{}');
        localStorage.setItem('settings', JSON.stringify({ ...kept, callBlur: true }));
      });
      await view.page.reload();
      await own.join(['me', ADA]);
      const starts = await own.shell.read('starts');
      assert.equal(starts.at(-1).blur, true);
    }
  );

  check('without sound effects a call only rings', inAda, async (own, view) => {
    await view.page.evaluate(() => {
      const kept = JSON.parse(localStorage.getItem('settings'));
      localStorage.setItem('settings', JSON.stringify({ ...kept, callSounds: false }));
    });
    await view.page.reload();
    await view.page.getByTestId('room-call').click();
    await own.tile('called').waitFor();
    await eventually(async () => (await own.call.tones()).started, 2, 'it rings');
    await own.shell.does('people', ['me', ADA]);
    await own.tile(ADA).waitFor();
    await own.shell.does('people', ['me']);
    await own.shell.does('people', ['me', ADA], { [ADA]: { hand: 1 } });
    await view.page.waitForTimeout(500);
    assert.equal((await own.call.tones()).started, 2);
  });

  check('a ring that comes to nothing closes the call', inAda, async (own, view) => {
    await view.page.getByTestId('room-call').click();
    await own.tile('called').waitFor();
    await own.shell.does('end');
    await eventually(() => own.stage.count(), 0);
    assert.equal(await view.button('End').count(), 0);
    assert.equal((await own.shell.read('starts')).length, 1, 'it is not tried again');
    const { started } = await own.call.tones();
    await view.page.waitForTimeout(3_500);
    assert.equal((await own.call.tones()).started, started, 'silent');
  });

  check('people are heard as they come and go', upright, async (own) => {
    const started = async () => (await own.call.tones()).started;
    await own.join(['me', ADA]);
    await eventually(started, 1, 'oneself, and not who is there already');
    await own.shell.does('people', ['me', ADA, BRAM]);
    await eventually(started, 2, 'who comes');
    await own.shell.does('people', ['me', BRAM]);
    await eventually(started, 3, 'who goes');
    await own.shell.does('does', BRAM, { camera: true });
    await own.shell.does('does', BRAM, { hand: 1 });
    await eventually(started, 4, 'a hand, and no camera');
  });

  check('the bar tells of the call in other rooms, and only there', upright, async (own, view) => {
    await own.join(['me', ADA], { [ADA]: { camera: true } });
    await own.call.calls('inCall', DECK, [ADA, '@robin:example.org']);
    assert.equal(await view.button('End').count(), 1);
    await view.page.evaluate((room) => {
      window.location.hash = `/home/${room}/`;
    }, HARBOR);
    await eventually(() => own.stage.count(), 0);
    assert.equal(
      (await own.shell.read('placed')).stage,
      undefined,
      'no picture under another room'
    );
    await view.sees(view.button('End').first());
    await view.page.evaluate((room) => {
      window.location.hash = `/home/${room}/`;
    }, DECK);
    await eventually(() => own.pictured(ADA), true, 'the call is as it was');
    assert.equal((await own.shell.read('starts')).length, 1);
  });
});
