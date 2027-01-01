// How what a person sends leaves the message box, in the whole app on the
// mock backend: the words and the reply with their files, the order of
// everything, the cards of what takes long, and what becomes of a message
// that is canceled, refused, or cut off by a lost connection or a reload.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ATTIC,
  HARBOR,
  composerSuite,
  eventually,
  inHarbor,
  picture,
  words,
} from './support/composer.mjs';
import { pressAsItComes, pressSettled, settled } from './support/pressAsItComes.mjs';
import { pressTwice } from './support/pressTwice.mjs';

const ADA = '@ada:example.org';
const relatesTo = ({ replyTo, threadRoot, content }) => ({
  replyTo,
  threadRoot,
  mentions: content['m.mentions'],
});
/** What the send queue got of texts, as `files` gives it of files. */
const texts = async (composer) =>
  (await composer.texts()).map(({ content, replyTo, focus, eventType }) => ({
    content,
    replyTo,
    threadRoot: focus.t === 'thread' ? focus.rootId : undefined,
    eventType,
  }));
/** The commands' suggestion is taken with Tab. */
const command = async (composer, name) => {
  await composer.box.click();
  await composer.keys.type(`/${name}`);
  await composer.keys.press('Tab');
};
const quote = (view) => view.button('Cancel reply');

composerSuite((check) => {
  check('the words go with one file as its caption', {}, async (composer) => {
    await composer.open('Attic');
    await composer.attach(words('a.txt'));
    await composer.has('a.txt');
    await composer.write('The **first** note');
    await composer.send();
    await eventually(async () => (await composer.files()).length, 1);
    await composer.holds('');
    const [file] = await composer.files();
    assert.equal(file.content.filename, 'a.txt');
    assert.equal(file.content.body, 'The **first** note');
    assert.equal(file.content.format, 'org.matrix.custom.html');
    assert.equal(file.content.formatted_body, 'The <strong data-md="**">first</strong> note');
    assert.deepEqual(file.content['m.mentions'], {});
    assert.deepEqual(await composer.texts(), []);
  });

  check('words sent at once wait for the file still being read', {}, async (composer) => {
    await composer.open('Attic');
    const { page } = composer;
    await composer.write('Look at this');
    await composer.holdReading();
    await composer.attach(words('a.txt'));
    await composer.send();
    await page.waitForTimeout(200);
    assert.deepEqual(await composer.went(), []);
    await composer.holds('Look at this');
    await composer.letRead();
    await composer.sent([ATTIC, 'a.txt']);
    assert.equal((await composer.file(0)).content.body, 'Look at this');
    await composer.holds('');

    // Who writes on is not done yet.
    await composer.write('And');
    await composer.holdReading();
    await composer.attach(words('b.txt'));
    await composer.send();
    await composer.write(' this');
    await composer.letRead();
    await composer.has('b.txt');
    await page.waitForTimeout(200);
    await composer.holds('And this');
    await composer.sent([ATTIC, 'a.txt']);
    await composer.send();
    await composer.sent([ATTIC, 'a.txt'], [ATTIC, 'b.txt']);

    // Who left the room meanwhile finds it there, not sent.
    await composer.write('Third');
    await composer.holdReading();
    await composer.attach(words('c.txt'));
    await composer.send();
    await composer.open('Trail Notes');
    await composer.letRead();
    await page.waitForTimeout(200);
    await composer.open('Attic');
    await composer.has('c.txt');
    await composer.holds('Third');
    await composer.sent([ATTIC, 'a.txt'], [ATTIC, 'b.txt']);
  });

  check('a file whose reading never ends can be taken off', {}, async (composer, view) => {
    const { page } = composer;
    await composer.open('Attic');
    await composer.write('Without it');
    await composer.holdReading();
    await composer.attach(words('a.txt'));
    // It shows that the message waits for it.
    await composer.has('a.txt');
    const reading = composer.board.getByRole('group', { name: 'a.txt' });
    assert.equal(await reading.getAttribute('aria-busy'), 'true');
    assert.equal(await reading.getByRole('img', { name: 'Reading file…', exact: true }).count(), 1);
    await composer.send();
    await page.waitForTimeout(200);
    assert.deepEqual(await composer.went(), []);
    await view.button('Cancel Upload').click();
    await composer.board.waitFor({ state: 'detached' });
    // The message is another one now: it goes when it is sent again.
    await page.waitForTimeout(200);
    await composer.holds('Without it');
    assert.deepEqual(await composer.went(), []);
    await composer.send();
    await composer.sent([ATTIC, 'Without it']);
    await composer.letRead();
    await page.waitForTimeout(400);
    assert.equal(await composer.board.count(), 0);
  });

  check('and after several files as a message of their own', {}, async (composer) => {
    await composer.open('Attic');
    await composer.attach(words('a.txt'), words('b.txt'));
    await composer.has('a.txt', 'b.txt');
    await composer.write('Both notes');
    await composer.board.getByRole('button', { name: 'Send' }).click();
    await composer.sent([ATTIC, 'a.txt'], [ATTIC, 'b.txt'], [ATTIC, 'Both notes']);
    const files = await composer.files();
    assert.deepEqual(
      files.map(({ content }) => content.body),
      ['a.txt', 'b.txt']
    );
    assert.deepEqual((await texts(composer))[0].content, {
      msgtype: 'm.text',
      body: 'Both notes',
      'm.mentions': {},
    });
    // Only blanks are no words.
    await composer.attach(words('c.txt'));
    await composer.has('c.txt');
    await composer.box.click();
    await composer.keys.type('   ');
    await composer.keys.press('Enter');
    await eventually(async () => (await composer.files()).length, 3);
    assert.equal((await composer.file(2)).content.body, 'c.txt');
    await composer.holds('');
  });

  check('a person named with a file is mentioned', inHarbor, async (composer, view) => {
    await composer.open('Harbor Plans');
    await composer.attach(words('a.txt'));
    await composer.has('a.txt');
    await composer.box.click();
    await composer.keys.type('For @Ada');
    await view.page
      .getByRole('button', { name: /Ada Quill/ })
      .first()
      .waitFor();
    await composer.keys.press('Tab');
    await composer.keys.press('Enter');
    await eventually(async () => (await composer.files()).length, 1);
    const [{ content }] = await composer.files();
    assert.deepEqual(content['m.mentions'], { user_ids: [ADA] });
    assert.match(content.formatted_body, /matrix\.to/);
  });

  check(
    'a reply goes with the words, else with the first file',
    inHarbor,
    async (composer, view) => {
      await composer.open('Harbor Plans');
      const reply = async (text) => {
        await view.press(text, 'Reply');
        await quote(view).waitFor();
      };
      await reply('High tide is at noon');
      await composer.attach(words('a.txt'));
      await composer.has('a.txt');
      await composer.write('With words');
      await composer.send();
      await eventually(
        async () => (await composer.files()).map(relatesTo),
        [{ replyTo: '$tides', threadRoot: undefined, mentions: { user_ids: [ADA] } }]
      );
      await quote(view).waitFor({ state: 'detached' });

      await reply('Two berths need planks');
      await composer.attach(words('b.txt'), words('c.txt'));
      await composer.has('b.txt', 'c.txt');
      await composer.write('After both');
      await composer.send();
      await eventually(
        async () => (await texts(composer)).map(relatesTo),
        [
          {
            replyTo: '$planks',
            threadRoot: undefined,
            mentions: { user_ids: ['@bram:example.org'] },
          },
        ]
      );
      const none = { replyTo: undefined, threadRoot: undefined, mentions: {} };
      assert.deepEqual((await composer.files()).slice(1).map(relatesTo), [none, none]);

      await reply('The dock survey is back');
      await composer.attach(words('d.txt'), words('e.txt'));
      await composer.has('d.txt', 'e.txt');
      await composer.send();
      await eventually(
        async () => (await composer.files()).slice(3).map(relatesTo),
        [{ replyTo: '$survey', threadRoot: undefined, mentions: { user_ids: [ADA] } }, none]
      );
    }
  );

  check('files go into the thread they are for', inHarbor, async (composer, view) => {
    await composer.open('Harbor Plans');
    // From the room, a reply in a thread opens the thread with the first file.
    await view.act('High tide is at noon', 'Reply in Thread');
    await quote(view).waitFor();
    await composer.attach(words('a.txt'), words('b.txt'));
    await composer.has('a.txt', 'b.txt');
    await composer.write('In the thread');
    await composer.send();
    await composer.sent([HARBOR, 'a.txt'], [HARBOR, 'b.txt'], [HARBOR, 'In the thread']);
    const roots = async () => [
      ...(await composer.files()).map(({ threadRoot }) => threadRoot),
      ...(await texts(composer)).map(({ threadRoot }) => threadRoot),
    ];
    assert.deepEqual(await roots(), ['$tides', '$tides', '$tides']);
    await view.message('High tide is at noon').first().waitFor();
    await eventually(() => view.message('See you at the pier').count(), 0, 'the thread is open');
    await composer.attach(words('c.txt'));
    await composer.has('c.txt');
    await composer.send();
    await eventually(async () => (await roots()).length, 4);
    assert.equal((await composer.file(2)).threadRoot, '$tides');
  });

  check('of many pictures the first goes before all are ready', {}, async (composer, view) => {
    const { page } = composer;
    await composer.open('Attic');
    const names = Array.from({ length: 6 }, (_, index) => `roof-${index}.png`);
    await composer.attach(...names.map((name) => picture(name)));
    await composer.has(...names);
    // A picture is ready once its small one is drawn.
    await page.evaluate(() => {
      const { toBlob } = HTMLCanvasElement.prototype;
      const count = document.documentElement.dataset;
      count.drawn = '0';
      HTMLCanvasElement.prototype.toBlob = function draw(...args) {
        count.drawn = `${Number(count.drawn) + 1}`;
        return toBlob.apply(this, args);
      };
    });
    const drawn = () => page.evaluate(() => Number(document.documentElement.dataset.drawn));
    await view.world('hold', 'timeline.sendAttachment');
    await composer.send();
    await composer.sent([ATTIC, 'roof-0.png']);
    await page.waitForTimeout(300);
    assert.ok((await drawn()) <= 2, `${await drawn()} are ready`);
    // What is left to do counts down.
    const left = (count) => [['+2', names.join(', '), `Preparing ${count} files…`]];
    await eventually(() => composer.waiting(), left(6));
    await page.evaluate(() => {
      window.world.release('timeline.sendAttachment');
      window.world.hold('timeline.sendAttachment');
    });
    await eventually(() => composer.waiting(), left(5));
    await view.world('release', 'timeline.sendAttachment');
    await composer.sent(...names.map((name) => [ATTIC, name]));
    assert.equal(await drawn(), 6);
    assert.ok((await composer.files()).every(({ content }) => content.info.w === 40));
  });

  check('nothing overtakes what was sent before it', {}, async (composer, view) => {
    await composer.open('Attic');
    await view.world('hold', 'timeline.sendAttachment');
    await composer.attach(words('a.txt'), words('b.txt'));
    await composer.has('a.txt', 'b.txt');
    await composer.write('With them');
    await composer.send();
    // The box is free at once.
    await composer.holds('');
    await composer.write('Later');
    await composer.send();
    await composer.attach(words('c.txt'));
    await composer.has('c.txt');
    await composer.send();
    // Each that takes long says what it is about and what it waits for.
    await eventually(
      () => composer.waiting(),
      [
        ['With them', 'Preparing 2 files…'],
        ['Later', 'Waiting for the message above'],
        ['c.txt', 'Waiting for the message above'],
      ]
    );
    await composer.sent([ATTIC, 'a.txt']);
    // Another room waits for nothing of this one.
    await view.openRoom('Trail Notes');
    await composer.open('Trail Notes');
    assert.deepEqual(await composer.waiting(), []);
    await composer.write('Elsewhere');
    await composer.send();
    await composer.sent([ATTIC, 'a.txt'], ['!trail:example.org', 'Elsewhere']);
    await view.world('release', 'timeline.sendAttachment');
    await composer.sent(
      [ATTIC, 'a.txt'],
      ['!trail:example.org', 'Elsewhere'],
      [ATTIC, 'b.txt'],
      [ATTIC, 'With them'],
      [ATTIC, 'Later'],
      [ATTIC, 'c.txt']
    );
    await composer.open('Attic');
    await eventually(() => composer.waiting(), []);
    await eventually(
      () => view.order('a.txt', 'b.txt', 'With them', 'Later', 'c.txt'),
      ['a.txt', 'b.txt', 'With them', 'Later', 'c.txt']
    );
  });

  for (const phone of [false, true]) {
    const where = phone ? ' on a phone' : '';
    check(
      `the next files leave a waiting message in sight${where}`,
      { ...inHarbor, phone },
      async (composer, view) => {
        await view.button('Attach').and(composer.page.locator(':enabled')).waitFor();
        await view.world('hold', 'timeline.sendAttachment');
        await composer.paste([words('a.txt')]);
        await composer.has('a.txt');
        await composer.send();
        await eventually(() => composer.waiting(), [['a.txt', 'Preparing…']]);
        await composer.paste([words('b.txt'), words('c.txt')]);
        await composer.has('b.txt', 'c.txt');
        const card = composer.page.locator('[data-outbox-entry]');
        await view.sees(card.getByText('a.txt'));
        await view.sees(composer.board.getByText('b.txt'));
        await view.sees(composer.board.getByText('c.txt'));
        await view.sees(composer.board.getByRole('button', { name: 'Send' }));
        // Where there is little room, all of them can still be scrolled to.
        const { page } = composer;
        const { width, height } = page.viewportSize();
        await composer.paste(
          ['d.txt', 'e.txt', 'f.txt', 'g.txt', 'h.txt'].map((name) => words(name))
        );
        // The board goes to the newest files as they come.
        await composer.has('b.txt', 'c.txt', 'd.txt', 'e.txt', 'f.txt', 'g.txt', 'h.txt');
        await page.setViewportSize({ width, height: 460 });
        await composer.board.getByText('b.txt').scrollIntoViewIfNeeded();
        await view.sees(composer.board.getByText('b.txt'));
        await view.sees(composer.board.getByRole('button', { name: 'Send' }));
        await page.setViewportSize({ width, height });
        await view.button('Cancel message').click();
        await eventually(() => composer.waiting(), [['a.txt', WAITS, 'Put back', 'Delete']]);
      }
    );
  }

  check('a quick message shows no card', {}, async (composer) => {
    await composer.open('Attic');
    await composer.page.evaluate(() => {
      new MutationObserver(() => {
        if (document.querySelector('[data-outbox-entry]')) document.title = 'A card was shown';
      }).observe(document.body, { childList: true, subtree: true });
    });
    await composer.attach(words('a.txt'));
    await composer.has('a.txt');
    await composer.write('Quick');
    await composer.send();
    await composer.sent([ATTIC, 'a.txt']);
    await composer.page.waitForTimeout(1200);
    assert.notEqual(await composer.page.title(), 'A card was shown');
  });

  check('a message that is canceled comes back to be changed', inHarbor, async (composer, view) => {
    await composer.open('Harbor Plans');
    await view.world('hold', 'timeline.sendAttachment');
    await view.press('High tide is at noon', 'Reply');
    await quote(view).waitFor();
    await composer.attach(words('a.txt'), words('b.txt'));
    await composer.has('a.txt', 'b.txt');
    await composer.write('Too soon');
    await composer.send();
    await quote(view).waitFor({ state: 'detached' });
    await view.button('Cancel message').click();
    await eventually(() => composer.waiting(), []);
    await composer.holds('Too soon');
    await quote(view).waitFor();
    await composer.has('a.txt', 'b.txt');
    await view.world('release', 'timeline.sendAttachment');
    await composer.page.waitForTimeout(300);
    // The first was on its way already; the send queue is asked to drop it.
    await composer.sent([HARBOR, 'a.txt']);
    assert.equal((await view.asked('timeline.cancel')).length, 1);
    await composer.has('a.txt', 'b.txt');
    await composer.send();
    await eventually(async () => (await texts(composer)).map(({ replyTo }) => replyTo), ['$tides']);
    assert.deepEqual(
      (await composer.files()).slice(1).map(({ text }) => text),
      ['What a.txt says', 'What b.txt says']
    );
  });

  check('with the files that are not gone yet', inHarbor, async (composer, view) => {
    await composer.open('Harbor Plans');
    await view.press('High tide is at noon', 'Reply');
    await quote(view).waitFor();
    await composer.attach(words('a.txt'), words('b.txt'), words('c.txt'));
    await composer.has('a.txt', 'b.txt', 'c.txt');
    // The first goes through, the second does not.
    await view.world('hold', 'timeline.sendAttachment');
    await composer.send();
    await composer.sent([HARBOR, 'a.txt']);
    await composer.page.evaluate(() => {
      window.world.release('timeline.sendAttachment');
      window.world.hold('timeline.sendAttachment');
    });
    await composer.sent([HARBOR, 'a.txt'], [HARBOR, 'b.txt']);
    await view.button('Cancel message').click();
    await composer.has('b.txt', 'c.txt');
    // The first took the reply along.
    assert.equal(await quote(view).count(), 0);
    await eventually(() => composer.waiting(), []);
  });

  const WAITS = 'Not sent. Put it back once the message box is empty';

  check('but never over what was written since: it waits', {}, async (composer, view) => {
    await composer.open('Attic');
    await view.world('hold', 'timeline.sendAttachment');
    await composer.attach(words('a.txt'), words('b.txt'));
    await composer.has('a.txt', 'b.txt');
    await composer.write('The **first**');
    await composer.send();
    await composer.write('The second');
    await view.button('Cancel message').click();
    const card = (state) => [['The **first**', state, 'Put back', 'Delete']];
    await eventually(() => composer.waiting(), card(WAITS));
    await composer.holds('The second');
    assert.equal(await composer.board.count(), 0);
    // It does not go back as long as something else is there.
    const back = view.button('Put back');
    assert.equal(await back.getAttribute('aria-disabled'), 'true');
    await back.click({ force: true });
    await composer.page.waitForTimeout(100);
    await composer.holds('The second');
    await view.world('release', 'timeline.sendAttachment');

    // What is written next does not wait for it.
    await composer.send();
    await composer.sent([ATTIC, 'a.txt'], [ATTIC, 'The second']);
    await eventually(() => composer.waiting(), card('Not sent'));
    // A file or a reply is something else too.
    await composer.attach(words('c.txt'));
    await composer.has('c.txt');
    await eventually(() => composer.waiting(), card(WAITS));
    await composer.board.getByRole('button', { name: 'Cancel Upload' }).click();
    await eventually(() => composer.waiting(), card('Not sent'));
    await back.click();
    await eventually(() => composer.waiting(), []);
    await composer.holds('The **first**');
    await composer.has('a.txt', 'b.txt');
    await composer.send();
    await eventually(
      async () => (await composer.files()).slice(1).map(({ text }) => text),
      ['What a.txt says', 'What b.txt says']
    );
  });

  check('a refused one that is removed waits as well', {}, async (composer, view) => {
    await composer.open('Attic');
    await view.world('refuse', 'timeline.send', 'The room is closed');
    await composer.write('The first');
    await composer.send();
    await eventually(
      () => composer.waiting(),
      [['The first', 'Failed — The room is closed', 'Retry', 'Remove']]
    );
    await composer.write('The second');
    await view.button('Remove').click();
    await eventually(() => composer.waiting(), [['The first', WAITS, 'Put back', 'Delete']]);
    await composer.holds('The second');
    // Only this throws it away.
    await pressSettled(view.button('Delete'));
    await eventually(() => composer.waiting(), []);
    await composer.holds('The second');
  });

  check('a press made for what stood there deletes none', {}, async (composer, view) => {
    await composer.open('Attic');
    await view.world('refuse', 'timeline.send', 'The room is closed');
    const refused = async (next) => {
      await composer.send();
      await view.button('Remove').waitFor();
      await composer.write(next);
    };
    const waits = (text) => [text, WAITS, 'Put back', 'Delete'];
    await composer.write('The first');
    await refused('The second');
    // By the length of the reason, "Delete" comes where "Remove" is.
    await pressAsItComes(
      view.page,
      'Delete',
      `[...document.querySelectorAll('button')].find((one) => one.textContent === 'Remove').click()`
    );
    await settled(view.page);
    assert.deepEqual(await composer.waiting(), [waits('The first')]);
    await refused('In the box');
    await view.button('Remove').click();
    await eventually(() => composer.waiting(), [waits('The first'), waits('The second')]);
    // The one above comes down where the last one was.
    await settled(view.page);
    await pressTwice(view.page, view.button('Delete').last());
    await eventually(() => composer.waiting(), [waits('The first')]);
    // It goes up as another comes below it.
    await settled(view.page);
    await Promise.all([
      pressAsItComes(view.page, 'Delete', '', 'Failed — The room is closed'),
      composer.send(),
    ]);
    await settled(view.page);
    await eventually(
      () => composer.waiting(),
      [
        ['The first', 'Not sent', 'Put back', 'Delete'],
        ['In the box', 'Failed — The room is closed', 'Retry', 'Remove'],
      ]
    );
    await pressSettled(view.button('Delete'));
    await eventually(async () => (await composer.waiting()).length, 1);
  });

  check('and is still there after a reload, not sent', {}, async (composer, view) => {
    await composer.open('Attic');
    await view.world('hold', 'timeline.sendAttachment');
    await composer.attach(words('a.txt', 'as it was'));
    await composer.has('a.txt');
    await composer.write('The first');
    await composer.send();
    await composer.write('The second');
    await view.button('Cancel message').click();
    await eventually(() => composer.waiting(), [['The first', WAITS, 'Put back', 'Delete']]);
    await composer.page.waitForTimeout(300);
    await composer.page.reload();
    await composer.open('Attic');
    await composer.holds('The second');
    await eventually(() => composer.waiting(), [['The first', WAITS, 'Put back', 'Delete']]);
    await composer.page.waitForTimeout(300);
    assert.deepEqual(await composer.went(), []);
    await composer.send();
    await composer.sent([ATTIC, 'The second']);
    await view.button('Put back').click();
    await composer.holds('The first');
    await composer.has('a.txt');
    await composer.send();
    await eventually(
      async () => (await composer.files()).map(({ text, content }) => [text, content.body]),
      [['as it was', 'The first']]
    );
  });

  check('it goes back where it was written', inHarbor, async (composer, view) => {
    await composer.open('Harbor Plans');
    await view.act('High tide is at noon', 'Reply in Thread');
    await composer.write('Opens the thread');
    await composer.send();
    await eventually(() => view.message('See you at the pier').count(), 0, 'the thread is open');
    await view.world('hold', 'timeline.sendAttachment');
    await composer.attach(words('a.txt'));
    await composer.has('a.txt');
    await composer.write('For the thread');
    await composer.send();
    await composer.write('More for it');
    await view.button('Cancel message').click();
    await eventually(() => composer.waiting(), [['For the thread', WAITS, 'Put back', 'Delete']]);
    // The box of the room is empty, but that is another one.
    await composer.open('Attic');
    await composer.open('Harbor Plans');
    await view.message('See you at the pier').first().waitFor();
    await composer.holds('');
    await eventually(
      () => composer.waiting(),
      [['For the thread', 'in thread', WAITS, 'Put back', 'Delete']]
    );
  });

  check('a refused message stays, and goes on where it was', {}, async (composer, view) => {
    await composer.open('Attic');
    await view.world('hold', 'timeline.sendAttachment');
    await composer.attach(words('a.txt'), words('b.txt'));
    await composer.has('a.txt', 'b.txt');
    await composer.write('Both');
    await composer.send();
    await composer.sent([ATTIC, 'a.txt']);
    await view.world('hold', 'timeline.send');
    await view.world('refuse', 'timeline.send', 'The room is closed');
    await view.world('release', 'timeline.sendAttachment');
    await eventually(async () => (await composer.files()).length, 2);
    await view.world('release', 'timeline.send');
    await eventually(
      () => composer.waiting(),
      [['Both', 'Failed — The room is closed', 'Retry', 'Remove']]
    );
    // What was sent later waits, and says so.
    await composer.write('Later');
    await composer.send();
    await eventually(
      () => composer.waiting(),
      [
        ['Both', 'Failed — The room is closed', 'Retry', 'Remove'],
        ['Later', 'Waiting for the message above'],
      ]
    );
    await view.button('Retry').click();
    await eventually(async () => (await composer.texts()).length, 2);
    await view.world('allow', 'timeline.send');
    await view.button('Retry').click();
    await eventually(() => composer.waiting(), []);
    // The files went once, and every try of the words is the same message.
    assert.deepEqual(
      (await composer.files()).map(({ filename }) => filename),
      ['a.txt', 'b.txt']
    );
    const tries = await composer.texts();
    assert.deepEqual(
      tries.map(({ content }) => content.body),
      ['Both', 'Both', 'Both', 'Later']
    );
    assert.equal(new Set(tries.slice(0, 3).map(({ txnId }) => txnId)).size, 1);
    assert.notEqual(tries[3].txnId, tries[0].txnId);
  });

  check('a file the homeserver finds too large says so', {}, async (composer, view) => {
    await composer.open('Attic');
    await view.world('refuse', 'timeline.sendAttachment', 'No', 'matrix', {
      errcode: 'M_TOO_LARGE',
      status: 413,
    });
    await composer.attach(words('a.txt'));
    await composer.has('a.txt');
    await composer.send();
    await eventually(
      () => composer.waiting(),
      [['a.txt', 'Failed — too large for your homeserver', 'Retry', 'Remove']]
    );
    await composer.write('Without it');
    await composer.send();
    await view.button('Remove').click();
    await eventually(
      async () => (await texts(composer)).map(({ content }) => content.body),
      ['Without it']
    );
    await eventually(() => composer.waiting(), []);
    assert.deepEqual(await composer.files(), []);
  });

  /** Pastes more than a browser keeps: 101 MB, all of it blank. */
  const pasteFilm = async (composer) => {
    await composer.page.evaluate(() => {
      const data = new DataTransfer();
      data.items.add(new File([new Uint8Array(101 * 1024 * 1024)], 'film.bin'));
      const pasted = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
      // Firefox leaves out what a page gives it when it makes one.
      Object.defineProperty(pasted, 'clipboardData', { value: data });
      document.querySelector('[data-editable-name="RoomInput"]').dispatchEvent(pasted);
    });
    await composer.has('film.bin');
  };

  check('a file this device cannot keep goes up at once', {}, async (composer, view) => {
    await composer.open('Attic');
    await view.world('hold', 'timeline.sendAttachment');
    await pasteFilm(composer);
    await composer.write('The whole film');
    await composer.send();
    const [asked] = await eventuallyOne(() => view.asked('timeline.sendAttachment'));
    assert.equal(typeof asked.direct, 'string');
    await view.world('uploaded', 50, 200);
    const note = 'Too large to keep on this device: if Dirac closes, the upload starts over';
    await eventually(() => composer.waiting(), [['The whole film', 'Uploading 25%', note]]);
    // It is given up with the card, and the words come back.
    await view.button('Cancel message').click();
    await eventually(async () => (await view.asked('media.cancelUpload')).length, 1);
    assert.equal((await view.asked('media.cancelUpload'))[0].progress, asked.direct);
    await composer.holds('The whole film');
    assert.deepEqual(await composer.files(), []);
  });

  check('and tries again when the connection was lost', {}, async (composer, view) => {
    await composer.open('Attic');
    await view.world('refuseOnce', 'timeline.sendAttachment', 'Gone', 'network');
    await pasteFilm(composer);
    await composer.send();
    await eventually(async () => {
      const [card = []] = await composer.waiting();
      return card[1]?.replace(/at .*/, 'at …');
    }, 'Upload interrupted, trying again at …');
    await eventually(
      async () => (await composer.files()).map(({ filename }) => filename),
      ['film.bin']
    );
    const [first, second] = await view.asked('timeline.sendAttachment');
    assert.equal(first.txnId, second.txnId);
    await eventually(() => composer.waiting(), []);
  });

  check('a file goes up at once when the device is full', {}, async (composer, view) => {
    await composer.open('Attic');
    await view.world('refuseOnce', 'timeline.sendAttachment', 'Disk full', 'storage');
    await composer.attach(words('a.txt'));
    await composer.has('a.txt');
    await composer.send();
    await eventually(
      async () => (await composer.files()).map(({ text }) => text),
      ['What a.txt says']
    );
    const [kept, direct] = await view.asked('timeline.sendAttachment');
    assert.equal(kept.direct, undefined);
    assert.equal(typeof direct.direct, 'string');
    assert.equal(direct.txnId, kept.txnId);
  });

  check('a reload in the middle sends the rest, once', {}, async (composer, view) => {
    await composer.open('Attic');
    await view.world('hold', 'timeline.sendAttachment');
    await composer.attach(words('a.txt', 'first'), words('b.txt', 'second'));
    await composer.has('a.txt', 'b.txt');
    await composer.write('Both of them');
    await composer.send();
    await composer.sent([ATTIC, 'a.txt']);
    const [before] = await view.asked('timeline.sendAttachment');
    // Written down by now: nothing would be lost, so nothing is asked.
    await eventually(
      () =>
        composer.page.evaluate(() => {
          const leaving = new Event('beforeunload', { cancelable: true });
          return window.dispatchEvent(leaving);
        }),
      true
    );
    await composer.page.reload();
    await composer.open('Attic');
    await composer.sent([ATTIC, 'a.txt'], [ATTIC, 'b.txt'], [ATTIC, 'Both of them']);
    const files = await composer.files();
    assert.deepEqual(
      files.map(({ text }) => text),
      ['first', 'second']
    );
    assert.equal(files[0].txnId, before.txnId, 'the send queue knows it for the same message');
    // That the send queue has them is written down a moment after it does.
    await composer.page.waitForTimeout(300);
    await composer.page.reload();
    await composer.open('Attic');
    await composer.page.waitForTimeout(500);
    assert.deepEqual(await composer.went(), []);

    // What the send queue took before the reload is not given to it again.
    await view.world('hold', 'timeline.sendAttachment');
    await composer.attach(words('c.txt'), words('d.txt'));
    await composer.has('c.txt', 'd.txt');
    await composer.send();
    await composer.sent([ATTIC, 'c.txt']);
    await composer.page.evaluate(() => {
      window.world.release('timeline.sendAttachment');
      window.world.hold('timeline.sendAttachment');
    });
    await composer.sent([ATTIC, 'c.txt'], [ATTIC, 'd.txt']);
    await composer.page.waitForTimeout(300);
    await composer.page.reload();
    await composer.open('Attic');
    await composer.sent([ATTIC, 'd.txt']);
    await composer.page.waitForTimeout(300);
    await composer.sent([ATTIC, 'd.txt']);
  });

  check('a command that writes goes after the files', {}, async (composer) => {
    await composer.open('Attic');
    await composer.attach(words('a.txt'));
    await composer.has('a.txt');
    await command(composer, 'shrug');
    await composer.keys.type('who knows');
    await composer.keys.press('Enter');
    await composer.sent([ATTIC, 'a.txt'], [ATTIC, '¯\\_(ツ)_/¯ who knows']);
    assert.equal((await composer.file(0)).content.body, 'a.txt');
    await composer.holds('');
  });

  check('and takes the reply, which goes out once', inHarbor, async (composer, view) => {
    await composer.open('Harbor Plans');
    const none = { replyTo: undefined, threadRoot: undefined, mentions: {} };
    const toAda = { replyTo: '$tides', threadRoot: undefined, mentions: { user_ids: [ADA] } };
    await view.press('High tide is at noon', 'Reply');
    await quote(view).waitFor();
    await composer.attach(words('a.txt'));
    await composer.has('a.txt');
    await command(composer, 'me');
    await composer.keys.type('waves');
    await composer.keys.press('Enter');
    await eventually(async () => (await texts(composer)).map(relatesTo), [toAda]);
    assert.equal((await texts(composer))[0].content.msgtype, 'm.emote');
    assert.deepEqual((await composer.files()).map(relatesTo), [none]);
    await quote(view).waitFor({ state: 'detached' });
    await composer.holds('');

    // With nothing to write, the files take it.
    await view.press('Two berths need planks', 'Reply');
    await quote(view).waitFor();
    await composer.attach(words('b.txt'));
    await composer.has('b.txt');
    await command(composer, 'me');
    await composer.keys.press('Enter');
    await eventually(
      async () => (await composer.files()).slice(1).map(({ replyTo }) => replyTo),
      ['$planks']
    );
    await quote(view).waitFor({ state: 'detached' });
    assert.equal((await texts(composer)).length, 1);
  });

  check('a sticker is sent by itself, with the reply', inHarbor, async (composer, view) => {
    await composer.open('Harbor Plans');
    await view.world('setAccountData', 'im.ponies.user_emotes', {
      pack: { display_name: 'Mine', usage: ['sticker'] },
      images: { gull: { url: 'mxc://example.org/gull', body: 'A gull', info: { w: 64, h: 64 } } },
    });
    await view.press('High tide is at noon', 'Reply');
    await quote(view).waitFor();
    await composer.write('Not yet');
    await composer.attach(words('a.txt'));
    await composer.has('a.txt');
    await view.button('Stickers').click();
    await view.over.getByRole('button', { name: /gull/i }).first().click();
    await eventually(async () => (await texts(composer)).length, 1);
    const [sticker] = await texts(composer);
    assert.equal(sticker.eventType, 'm.sticker');
    assert.equal(sticker.content.url, 'mxc://example.org/gull');
    assert.equal(sticker.content.body, 'A gull');
    assert.deepEqual(relatesTo(sticker), {
      replyTo: '$tides',
      threadRoot: undefined,
      mentions: { user_ids: [ADA] },
    });
    // The reply is used up; the words and the file stay.
    await quote(view).waitFor({ state: 'detached' });
    await composer.holds('Not yet');
    await composer.has('a.txt');
  });

  check(
    'one that opens a thread closes the board, also with a mouse on a tablet',
    {
      ...inHarbor,
      phone: true,
      screen: { viewport: { width: 1024, height: 768 }, isMobile: false, hasTouch: false },
    },
    async (composer, view) => {
      const { page } = composer;
      await composer.open('Harbor Plans');
      await view.world('setAccountData', 'im.ponies.user_emotes', {
        pack: { display_name: 'Mine', usage: ['sticker'] },
        images: { gull: { url: 'mxc://example.org/gull', body: 'A gull', info: { w: 64, h: 64 } } },
      });
      await view.act('High tide is at noon', 'Reply in Thread');
      await quote(view).waitFor();
      // The board gives way to the text, which gets the focus for the reply.
      await view.ready();
      const box = page.locator('[data-room-composer]');
      await box.getByRole('button', { name: 'Stickers', exact: true }).click();
      await box.getByRole('button', { name: /gull/i }).first().click();
      await eventually(async () => (await texts(composer)).length, 1);
      assert.equal(relatesTo((await texts(composer))[0]).threadRoot, '$tides');
      await quote(view).waitFor({ state: 'detached' });
      await box.getByPlaceholder('Search').waitFor({ state: 'detached' });
    }
  );

  check('an animated picture keeps moving in its small one', {}, async (composer) => {
    await composer.open('Attic');
    const moving = (name, mimeType) => ({
      name,
      mimeType,
      buffer: readFileSync(new URL(`./fixtures/pack-media/${name}`, import.meta.url)),
    });
    const small = moving('animation.gif', 'image/gif');
    // 4096 pixels each way.
    const large = moving('huge-animation.webp', 'image/webp');
    await composer.attach(small, large);
    await composer.has(small.name, large.name);
    await composer.send();
    await eventually(async () => (await composer.files()).length, 2);
    const files = await composer.files();
    assert.deepEqual(
      files.map(({ content, size }) => [content.info.is_animated, size]),
      [
        [true, small.buffer.length],
        [true, large.buffer.length],
      ]
    );
    // The first is as good as its small one. A still of the second would be a PNG.
    assert.equal(files[0].thumbnail, undefined);
    const { mimeType, width, height } = files[1].thumbnail;
    assert.deepEqual([mimeType, width, height], ['image/webp', 600, 600]);
  });

  check('also when the room is left as soon as it is sent', {}, async (composer) => {
    await composer.open('Attic');
    const name = 'huge-animation.webp';
    const buffer = readFileSync(new URL(`./fixtures/pack-media/${name}`, import.meta.url));
    await composer.attach({ name, mimeType: 'image/webp', buffer });
    await composer.has(name);
    await composer.send();
    await composer.open('Trail Notes');
    const { thumbnail } = await composer.file(0);
    assert.equal(thumbnail.mimeType, 'image/webp');
  });

  check('also when it is sent before it was read', {}, async (composer) => {
    await composer.open('Attic');
    const name = 'huge-animation.webp';
    const buffer = readFileSync(new URL(`./fixtures/pack-media/${name}`, import.meta.url));
    await composer.holdReading();
    await composer.attach({ name, mimeType: 'image/webp', buffer });
    await composer.has(name);
    await composer.send();
    await composer.letRead();
    const { thumbnail } = await composer.file(0);
    assert.equal(thumbnail.mimeType, 'image/webp');
  });

  check(
    'on a phone nothing is attached or sent while a message is edited',
    { ...inHarbor, phone: true },
    async (composer, view) => {
      const { page } = composer;
      const sheet = page.getByRole('dialog');
      await view.button('Attach').and(page.locator(':enabled')).waitFor();
      await composer.paste([picture('roof.png')]);
      await composer.has('roof.png');
      const message = view.message('See you at the pier').last();
      await message.dispatchEvent('contextmenu');
      await sheet.getByRole('button', { name: 'Edit Message', exact: true }).click();
      await view.button('Cancel editing').waitFor();
      await sheet.waitFor({ state: 'detached' });
      assert.ok(await view.button('Attach').isDisabled());
      assert.ok(await composer.board.getByRole('button', { name: 'Send' }).isDisabled());
      await composer.box.tap();
      await composer.keys.type('!');
      await view.button('Send').last().tap();
      await view.button('Cancel editing').waitFor({ state: 'detached' });
      assert.equal((await view.asked('timeline.edit')).length, 1);
      assert.deepEqual(await composer.went(), []);
      await composer.has('roof.png');
      await composer.board.getByRole('button', { name: 'Send' }).tap();
      await composer.sent([HARBOR, 'roof.png']);
    }
  );
});

/** What `read` gives once it gives anything. */
async function eventuallyOne(read) {
  let found = [];
  await eventually(async () => {
    found = await read();
    return found.length > 0;
  }, true);
  return found;
}
