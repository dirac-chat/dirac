// What waits in a message box and is not sent yet, in the whole app on the
// mock backend: its words, its reply and its files stay with the room, the
// thread and the account they are for, through every way of leaving, and go
// nowhere else.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ATTIC,
  Composer,
  HARBOR,
  TRAIL,
  composerSuite,
  eventually,
  inHarbor,
  picture,
  words,
} from './support/composer.mjs';
import { inMacApp } from './support/mainView.mjs';
import { pressAsItComes, pressSettled } from './support/pressAsItComes.mjs';

const quote = (view) => view.button('Cancel reply');
/** The other account of the same person, which is in the same rooms. */
const other = { start: { secondAccount: true } };

/** A picture that no format makes small, and settings to compress it unasked. */
const NOISE = () =>
  picture('large.png', 700, 500, (x, y) => {
    const mixed = Math.imul(x * 7919 + y * 104729 + 13, 2654435761) >>> 0;
    // Gray: Firefox keeps every color of a JPEG of this quality, and saves little.
    const light = Math.imul(mixed ^ (mixed >>> 15), 2246822519) >>> 24;
    return [light, light, light];
  });
const COMPRESSING = {
  settings: {
    imageCompression: {
      categories: { lossless: { enabled: true, askAboveMib: 0.05, autoAboveMib: 0.1 } },
    },
  },
};

/** Goes to an account by its picture in the rail, and to a room of it. */
const toAccount = async (composer, view, name, room) => {
  await view.page
    .getByTestId('account-home')
    .and(view.page.getByLabel(`${name}: Home`))
    .click();
  // The account before it may have the same room open until this one shows.
  await view.page
    .getByTestId('home-tab')
    .and(view.page.getByLabel(`${name}: Home`))
    .waitFor();
  await view.row(room).waitFor();
  await composer.open(room);
};

/** Who sent what, and where to. */
const senders = async (composer) =>
  (await composer.calls()).map(({ account, params }) => [
    account,
    params.roomId,
    params.filename ?? params.content.body,
  ]);

/** The same app in a second tab, in the room that is open. */
const secondTab = async (view) => {
  const page = await view.context.newPage();
  const next = new view.constructor(view.context, page);
  await page.goto(view.page.url());
  return new Composer(next);
};

composerSuite((check) => {
  check('a room has what another tab left in it', {}, async (composer) => {
    await composer.open('Attic');
    await composer.open('Trail Notes');
    const tab = await secondTab(composer.view);
    await tab.open('Attic');
    await tab.write('Long thoughts');
    await tab.open('Trail Notes');
    await tab.page.close();
    await composer.page.bringToFront();
    await composer.open('Attic');
    await composer.holds('Long thoughts');
    await composer.write(' of mine');
    await composer.open('Trail Notes');
    await composer.page.reload();
    await composer.open('Attic');
    await composer.holds('Long thoughts of mine');
  });

  check('and no more what was sent from there', inHarbor, async (composer, view) => {
    await composer.open('Harbor Plans');
    await view.press('High tide is at noon', 'Reply');
    await quote(view).waitFor();
    await composer.write('Aye');
    await composer.open('Attic');
    const tab = await secondTab(view);
    await tab.open('Harbor Plans');
    await tab.holds('Aye');
    await quote(tab.view).waitFor();
    await tab.send();
    await tab.sent([HARBOR, 'Aye']);
    await composer.page.bringToFront();
    await composer.open('Harbor Plans');
    await composer.page.waitForTimeout(200);
    await composer.holds('');
    assert.equal(await quote(view).count(), 0);
  });

  check('words written in two tabs at once are both kept', {}, async (composer) => {
    await composer.open('Attic');
    await composer.write('In the first');
    const tab = await secondTab(composer.view);
    await tab.open('Attic');
    await tab.holds('');
    await tab.write('In the second');
    await tab.open('Trail Notes');
    await tab.page.close();
    await composer.page.bringToFront();
    // It is not put into the box one writes in.
    await composer.holds('In the first');
    await composer.open('Trail Notes');
    await composer.open('Attic');
    await composer.holds('In the second\nIn the first');
  });

  check('words, reply and files wait in their room', inHarbor, async (composer, view) => {
    await composer.open('Harbor Plans');
    await view.press('High tide is at noon', 'Reply');
    await quote(view).waitFor();
    await composer.write('For the harbor');
    await composer.attach(words('harbor.txt'), picture('dock.png'));
    await composer.has('harbor.txt', 'dock.png');
    await composer.card('dock.png').getByRole('button', { name: 'Spoiler' }).click();

    await composer.open('Attic');
    await composer.holds('');
    assert.equal(await composer.board.count(), 0);
    assert.equal(await quote(view).count(), 0);
    await composer.write('For the attic');
    await composer.attach(words('attic.txt'));
    await composer.has('attic.txt');

    await composer.open('Harbor Plans');
    await composer.holds('For the harbor');
    await composer.has('harbor.txt', 'dock.png');
    await quote(view).waitFor();
    const spoiler = composer.card('dock.png').getByRole('button', { name: 'Spoiler' });
    assert.equal(await spoiler.getAttribute('aria-pressed'), 'true');
    await composer.send();
    await composer.sent([HARBOR, 'harbor.txt'], [HARBOR, 'dock.png'], [HARBOR, 'For the harbor']);
    await composer.open('Attic');
    await composer.holds('For the attic');
    await composer.has('attic.txt');
    await composer.send();
    await eventually(async () => (await composer.went()).slice(3), [[ATTIC, 'attic.txt']]);
    assert.equal((await composer.file(2)).content.body, 'For the attic');
  });

  // The app's way to its backend stopped answering, and its user has it restart.
  const banner = (view) => view.page.getByTestId('bridge-stopped');
  const filesAndWords = async (composer, view, before = []) => {
    await composer.write('For the harbor');
    await composer.paste([words('harbor.txt'), picture('dock.png')]);
    await composer.has(...before, 'harbor.txt', 'dock.png');
    await composer.card('dock.png').getByRole('button', { name: 'Spoiler' }).click();
    await view.page.evaluate(() => {
      /** @type {any} */ (window).beforeRestart = true;
      window.bridgeFault('channel');
    });
    await banner(view).waitFor();
  };
  const restarted = (view) =>
    view.page.waitForFunction(() => !(/** @type {any} */ (window).beforeRestart) && !!window.world);
  const kept = async (composer, before = []) => {
    await composer.holds('For the harbor');
    await composer.has(...before, 'harbor.txt', 'dock.png');
    const spoiler = composer.card('dock.png').getByRole('button', { name: 'Spoiler' });
    assert.equal(await spoiler.getAttribute('aria-pressed'), 'true');
  };

  check(
    'words and files are there again after a restart',
    { ...inHarbor, files: true },
    async (composer, view) => {
      await composer.open('Attic');
      await composer.attach(words('attic.txt'));
      await composer.has('attic.txt');
      await composer.open('Harbor Plans');
      await filesAndWords(composer, view);
      await banner(view).getByRole('button', { name: 'Restart' }).click();
      await restarted(view);
      await kept(composer);
      await composer.open('Attic');
      await composer.has('attic.txt');
      await composer.send();
      await composer.sent([ATTIC, 'attic.txt']);
    }
  );

  /** Has the app restart, and the next page starts only once the browser did, too. */
  const newBrowser = async (view, meanwhile = async () => undefined) => {
    await view.page.route('**/tests/main-view.html*', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<title>Between two pages</title>' })
    );
    await banner(view).getByRole('button', { name: 'Restart' }).click();
    await view.page.waitForFunction(() => document.title === 'Between two pages');
    await meanwhile();
    return view.startAgain(
      await view.page.evaluate(() => sessionStorage.getItem('dirac.updateCarry'))
    );
  };
  /** Files on the disk, as a person picks them: of a few bytes and of many. */
  const onDisk = async (run) => {
    const folder = await mkdtemp(join(tmpdir(), 'picked-'));
    const files = Object.entries({
      'few.txt': Buffer.from('Few bytes'),
      'many.bin': randomBytes(20_000_000),
    });
    try {
      const paths = files.map(([name]) => join(folder, name));
      await Promise.all(files.map(([, bytes], index) => writeFile(paths[index], bytes)));
      await run(
        paths,
        Object.fromEntries(
          files.map(([name, bytes]) => [name, createHash('sha256').update(bytes).digest('hex')])
        )
      );
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  };
  const FEW_AND_MANY = ['few.txt', 'many.bin'];
  const sentWhole = async (composer, view, sums) => {
    await composer.send();
    // The picture after them is taken last.
    await composer.file(FEW_AND_MANY.length);
    const taken = await view.world('attachmentSums');
    assert.deepEqual(Object.fromEntries(FEW_AND_MANY.map((name) => [name, taken[name]])), sums);
  };

  check(
    'after an update every byte of the files is there',
    { ...inHarbor, files: true },
    (composer, view) =>
      onDisk(async (paths, sums) => {
        await composer.open('Harbor Plans');
        await composer.attach(...paths);
        await composer.has(...FEW_AND_MANY);
        await composer.attach(picture('dock.png'));
        await composer.has(...FEW_AND_MANY, 'dock.png');
        await view.page.evaluate(() => {
          /** @type {any} */ (window).beforeRestart = true;
          window.takeUpdate();
        });
        await restarted(view);
        await composer.has(...FEW_AND_MANY, 'dock.png');
        await sentWhole(composer, view, sums);
      })
  );

  check(
    'words go at once in another room though the storage does not give files back',
    { ...inHarbor, files: true },
    async (composer, view) => {
      await composer.open('Harbor Plans');
      await composer.attach(words('harbor.txt'));
      await composer.has('harbor.txt');
      await composer.write('For the harbor');
      await view.page.addInitScript(() => {
        const { open } = IDBFactory.prototype;
        IDBFactory.prototype.open = function silent(name, ...rest) {
          return name === 'dirac-update-carry'
            ? /** @type {any} */ (new EventTarget())
            : Reflect.apply(open, this, [name, ...rest]);
        };
      });
      await view.page.evaluate(() => {
        /** @type {any} */ (window).beforeRestart = true;
        window.takeUpdate();
      });
      await restarted(view);
      await composer.holds('For the harbor');
      await composer.send();
      await composer.open('Attic');
      await composer.write('For the attic');
      await composer.send();
      await composer.sent([ATTIC, 'For the attic']);
      // The words for the harbor wait there, and its file is named.
      await composer.open('Harbor Plans');
      await view.page.getByText('Dirac couldn’t read them. harbor.txt').waitFor();
      await composer.holds('For the harbor');
      await composer.sent([ATTIC, 'For the attic']);
    }
  );

  for (const [end, whole, given] of /** @type {[string, boolean, string[]][]} */ ([
    ['file still comes back go with it', true, ['harbor.txt']],
    ['file still comes back wait if it is lost', false, ['harbor.txt']],
    ['files still come back wait if one of them is lost', false, ['harbor.txt', 'tide.txt']],
  ])) {
    check(`words sent while their ${end}`, { ...inHarbor, files: true }, async (composer, view) => {
      await composer.open('Harbor Plans');
      await composer.attach(...given.map((name) => words(name)));
      await composer.has(...given);
      await composer.write('For the harbor');
      // In the next page a file takes as long to copy as this suite wants.
      const lost = whole ? undefined : words('harbor.txt').buffer.length;
      await view.page.addInitScript((size) => {
        const { arrayBuffer } = Blob.prototype;
        const go = new Promise((resolve) => {
          window.addEventListener('let-copy', resolve, { once: true });
        });
        Blob.prototype.arrayBuffer = async function read() {
          await go;
          if (this.size === size) throw new DOMException('gone', 'NotFoundError');
          return arrayBuffer.call(this);
        };
      }, lost);
      await view.page.evaluate(() => {
        /** @type {any} */ (window).beforeRestart = true;
        window.takeUpdate();
      });
      await restarted(view);
      await composer.holds('For the harbor');
      await composer.send();
      await view.page.waitForTimeout(500);
      assert.deepEqual(await composer.went(), []);
      await view.page.evaluate(() => window.dispatchEvent(new Event('let-copy')));
      if (whole) {
        await composer.sent([HARBOR, 'harbor.txt']);
        assert.equal((await composer.file(0)).content.body, 'For the harbor');
        await composer.holds('');
        return;
      }
      await view.page.getByText('Dirac couldn’t read them. harbor.txt').waitFor();
      await composer.has(...given.slice(1));
      await view.page.waitForTimeout(500);
      await composer.holds('For the harbor');
      assert.deepEqual(await composer.went(), []);
    });
  }

  /** In the next page a file is only copied once the suite lets it (`let-copy`). */
  const holdCopying = (page) =>
    page.addInitScript(() => {
      const { arrayBuffer } = Blob.prototype;
      const go = new Promise((resolve) => {
        window.addEventListener('let-copy', resolve, { once: true });
      });
      Blob.prototype.arrayBuffer = async function read() {
        await go;
        return arrayBuffer.call(this);
      };
    });
  const letCopy = (page) => page.evaluate(() => window.dispatchEvent(new Event('let-copy')));
  const update = async (view) => {
    await view.page.evaluate(() => {
      /** @type {any} */ (window).beforeRestart = true;
      window.takeUpdate();
    });
    await restarted(view);
  };

  check(
    'a canceled message does not go back among files that still come back',
    { files: true },
    async (composer, view) => {
      await composer.open('Attic');
      await view.world('hold', 'timeline.sendAttachment');
      await composer.attach(words('a.txt'), words('b.txt'));
      await composer.has('a.txt', 'b.txt');
      await composer.write('The first');
      await composer.send();
      await composer.attach(words('c.txt'));
      await composer.has('c.txt');
      await view.button('Cancel message').click();
      const back = view.button('Put back');
      await back.waitFor();
      await holdCopying(view.page);
      await update(view);
      await back.waitFor();
      await eventually(() => back.getAttribute('aria-disabled'), 'true');
      await back.click({ force: true });
      await view.page.waitForTimeout(200);
      await composer.holds('');
      await letCopy(view.page);
      await composer.has('c.txt');
      await composer.holds('');
      await composer.board.getByRole('button', { name: 'Cancel Upload' }).click();
      await eventually(async () => (await back.getAttribute('aria-disabled')) === 'true', false);
      await back.click();
      await composer.holds('The first');
    }
  );

  check(
    'Enter as the room opens sends files that still come back',
    { files: true },
    async (composer, view) => {
      await composer.open('Trail Notes');
      await composer.attach(words('a.txt'));
      await composer.has('a.txt');
      await holdCopying(view.page);
      await view.page.addInitScript((room) => {
        /** @type {any} */ (window).worldAtStart = [['holdRoom', room]];
      }, TRAIL);
      await update(view);
      await composer.box.focus();
      await composer.keys.press('Enter');
      await view.world('releaseRoom', TRAIL);
      await view.page.waitForTimeout(200);
      assert.deepEqual(await composer.went(), []);
      await letCopy(view.page);
      await composer.sent([TRAIL, 'a.txt']);
    }
  );

  check(
    'after a restart of the browser itself every byte of the files is there',
    { ...inHarbor, files: 'over a new start' },
    (composer, view) =>
      onDisk(async (paths, sums) => {
        await composer.open('Harbor Plans');
        await composer.attach(...paths);
        await composer.has(...FEW_AND_MANY);
        await filesAndWords(composer, view, FEW_AND_MANY);
        const next = await newBrowser(view);
        const after = new Composer(next);
        await kept(after, FEW_AND_MANY);
        await sentWhole(after, next, sums);
      })
  );

  check(
    'a file that does not come back whole is named and not attached',
    { ...inHarbor, files: 'over a new start' },
    async (composer, view) => {
      await composer.open('Harbor Plans');
      await filesAndWords(composer, view);
      const next = await newBrowser(view, () =>
        view.page.evaluate(
          () =>
            new Promise((resolve, reject) => {
              const opened = indexedDB.open('dirac-update-carry', 1);
              opened.onerror = () => reject(opened.error);
              opened.onsuccess = () => {
                const change = opened.result.transaction('files', 'readwrite');
                const files = change.objectStore('files');
                const asked = files.openCursor();
                asked.onsuccess = () => {
                  const cursor = asked.result;
                  if (!cursor) return;
                  cursor.update(
                    cursor.value.map((each) =>
                      each.file.name === 'harbor.txt'
                        ? { ...each, file: new File([], 'harbor.txt') }
                        : each
                    )
                  );
                };
                change.oncomplete = () => {
                  opened.result.close();
                  resolve(undefined);
                };
                change.onabort = () => reject(change.error);
              };
            })
        )
      );
      const after = new Composer(next);
      await after.holds('For the harbor');
      await after.has('dock.png');
      await next.page
        .getByText(
          'Couldn’t attach these items. They’re folders or Dirac couldn’t read them. harbor.txt'
        )
        .waitFor();
    }
  );

  for (const phone of [false, true]) {
    check(
      `a restart that cannot keep the files asks first${phone ? ', on a phone' : ''}`,
      { ...inHarbor, phone },
      async (composer, view) => {
        await filesAndWords(composer, view);
        await view.page.evaluate(() => {
          IDBFactory.prototype.open = () => {
            throw new DOMException('no space', 'QuotaExceededError');
          };
        });
        const restart = banner(view).getByRole('button', { name: 'Restart' });
        const question = view.page.getByRole('alertdialog');
        await restart.click();
        await question
          .getByText(
            'If you restart, Dirac will keep what you typed, but you’ll need to attach or share unsent files again.'
          )
          .waitFor();
        await question.getByRole('button', { name: 'Keep waiting' }).click();
        await question.waitFor({ state: 'detached' });
        await kept(composer);
        assert.equal(
          await view.page.evaluate(() => /** @type {any} */ (window).beforeRestart),
          true
        );

        // It is asked a while after: a press then was meant for something else.
        await pressAsItComes(
          view.page,
          'Restart anyway',
          `[...document.querySelectorAll('button')].find((one) => one.textContent.trim() === 'Restart').click()`
        );
        await view.page.waitForTimeout(400);
        assert.equal(await question.count(), 1);
        await pressSettled(question.getByRole('button', { name: 'Restart anyway' }));
        await restarted(view);
        await composer.holds('For the harbor');
        assert.equal(await composer.board.count(), 0);
      }
    );
  }

  check('a restart asks once about a message on its way', inHarbor, async (composer, view) => {
    const asked = [];
    view.page.on('dialog', (dialog) => {
      asked.push(dialog.type());
      dialog.dismiss();
    });
    // The backend does not take it, and the page cannot write it down.
    await view.page.evaluate(() => {
      IDBObjectStore.prototype.put = () => {
        throw new DOMException('no space', 'QuotaExceededError');
      };
    });
    await view.world('hold', 'timeline.sendAttachment');
    await composer.attach(words('harbor.txt'));
    await composer.has('harbor.txt');
    await composer.send();
    await eventually(async () => (await composer.waiting()).length, 1);
    await composer.write('Written since');
    await view.page.evaluate(() => {
      /** @type {any} */ (window).beforeRestart = true;
      window.bridgeFault('channel');
    });
    await banner(view).getByRole('button', { name: 'Restart' }).click();
    const question = view.page.getByRole('alertdialog');
    await question
      .getByText(
        'Dirac can’t tell whether your pending messages went through. If you restart, you may lose those messages and their attachments.',
        { exact: true }
      )
      .waitFor();
    await pressSettled(question.getByRole('button', { name: 'Restart anyway' }));
    await restarted(view);
    await composer.holds('Written since');
    assert.deepEqual(asked, []);
  });

  check('a thread and its room have their own', inHarbor, async (composer, view) => {
    await composer.open('Harbor Plans');
    await composer.write('In the room');
    await composer.attach(words('room.txt'));
    await composer.has('room.txt');
    const thread = '$tides';
    const address = (path) =>
      composer.page.evaluate((hash) => {
        window.location.hash = hash;
      }, path);
    const opened = await (async () => {
      // A message sent into the thread first, so that it is there to open.
      await view.world('push', HARBOR, {
        id: '$in-thread',
        sender: '@ada:example.org',
        text: 'And low at six',
        threadRoot: thread,
      });
      const before = composer.page.url();
      await view.page.getByText('And low at six').first().click();
      await eventually(() => composer.page.url() !== before, true, 'the thread has an address');
      return composer.page.url();
    })();
    await composer.holds('');
    assert.equal(await composer.board.count(), 0);
    await composer.write('In the thread');
    await composer.attach(words('thread.txt'));
    await composer.has('thread.txt');
    await address(`#/home/${HARBOR}/`);
    await composer.holds('In the room');
    await composer.has('room.txt');
    await address(new URL(opened).hash);
    await composer.holds('In the thread');
    await composer.has('thread.txt');
    await composer.send();
    await composer.sent([HARBOR, 'thread.txt']);
    assert.equal((await composer.file(0)).threadRoot, thread);
    await address(`#/home/${HARBOR}/`);
    await composer.holds('In the room');
    await composer.send();
    await eventually(async () => (await composer.files()).length, 2);
    assert.equal((await composer.file(1)).threadRoot, undefined);
  });

  check(
    'what takes long ends in the room, with its thread open meanwhile',
    { ...inHarbor, ...COMPRESSING },
    async (composer, view) => {
      await composer.open('Harbor Plans');
      await view.world('push', HARBOR, {
        id: '$in-thread',
        sender: '@ada:example.org',
        text: 'And low at six',
        threadRoot: '$tides',
      });
      const link = view.page.getByText('And low at six').first();
      await link.waitFor();
      const back = () =>
        composer.page.evaluate((room) => {
          window.location.hash = `#/home/${room}/`;
        }, HARBOR);

      // Read while the thread is open.
      await composer.holdReading();
      await composer.attach(words('slow.txt'));
      await link.click();
      await eventually(() => composer.page.url().includes(encodeURIComponent('$tides')), true);
      await composer.letRead();
      await composer.page.waitForTimeout(300);
      assert.equal(await composer.board.count(), 0);
      await back();
      await composer.has('slow.txt');

      // Compressed while the thread is open.
      await composer.holdCompressing();
      await composer.attach(NOISE());
      await composer.has('slow.txt', 'large.png');
      await link.click();
      await eventually(() => composer.board.count(), 0);
      await composer.letCompress();
      await composer.page.waitForTimeout(500);
      assert.equal(await composer.board.count(), 0);
      await back();
      await composer
        .card('large.jpg')
        .getByText(/^Compressed · /)
        .waitFor();
      await composer.send();
      await composer.sent([HARBOR, 'slow.txt'], [HARBOR, 'large.jpg']);
      assert.ok((await composer.files()).every(({ threadRoot }) => threadRoot === undefined));
    }
  );

  // The apps write the words down as they are typed: they can end unheard.
  for (const what of ['words', 'words behind a waiting message', 'words with a file']) {
    const name = `in the apps, ${what} sent into a thread are not in the box of the room again`;
    check(name, { ...inHarbor, before: inMacApp }, async (composer, view) => {
      const { page } = composer;
      const kept = () =>
        page.evaluate(() =>
          Object.entries(localStorage)
            .filter(([key]) => key.startsWith('dirac.draft.text:'))
            .map(([, value]) => value)
            .join()
        );
      await composer.open('Harbor Plans');
      if (what.includes('behind')) {
        await view.world('hold', 'timeline.sendAttachment');
        await composer.attach(words('a.txt'));
        await composer.has('a.txt');
        await composer.send();
      }
      await view.act('High tide is at noon', 'Reply in Thread');
      await quote(view).waitFor();
      if (what.includes('file')) {
        await composer.attach(words('b.txt'));
        await composer.has('b.txt');
      }
      await composer.write('For the thread');
      await eventually(async () => (await kept()).includes('For the thread'), true, 'written down');
      await composer.send();
      await view.button('Back to the room').click();
      await view.message('See you at the pier').first().waitFor();
      await composer.holds('');
      assert.equal((await kept()).includes('For the thread'), false, 'nothing is kept of it');
      await page.reload();
      await composer.open('Harbor Plans');
      await composer.holds('');
    });
  }

  check('two accounts in one room share nothing', other, async (composer, view) => {
    await composer.open('Attic');
    await composer.write('From Robin');
    await composer.attach(words('robin.txt'));
    await composer.has('robin.txt');
    await toAccount(composer, view, 'Wren Vale', 'Attic');
    await composer.holds('');
    assert.equal(await composer.board.count(), 0);
    await composer.write('From Wren');
    await composer.attach(words('wren.txt'));
    await composer.has('wren.txt');
    await toAccount(composer, view, 'Robin Vale', 'Attic');
    await composer.holds('From Robin');
    await composer.has('robin.txt');
    await composer.send();
    await eventually(() => senders(composer), [['@robin:example.org', ATTIC, 'robin.txt']]);
    await toAccount(composer, view, 'Wren Vale', 'Attic');
    await composer.holds('From Wren');
    await composer.has('wren.txt');
    await composer.send();
    await eventually(
      () => senders(composer),
      [
        ['@robin:example.org', ATTIC, 'robin.txt'],
        ['@wren:example.org', ATTIC, 'wren.txt'],
      ]
    );
  });

  check('a message on its way stays with its account', other, async (composer, view) => {
    await composer.open('Attic');
    await view.world('hold', 'timeline.sendAttachment');
    await composer.attach(words('a.txt'), words('b.txt'));
    await composer.has('a.txt', 'b.txt');
    await composer.write('From Robin');
    await composer.send();
    await eventually(async () => (await senders(composer)).length, 1);
    await toAccount(composer, view, 'Wren Vale', 'Attic');
    assert.deepEqual(await composer.waiting(), []);
    await composer.write('From Wren');
    await composer.send();
    await eventually(
      async () => (await senders(composer)).at(-1),
      ['@wren:example.org', ATTIC, 'From Wren']
    );
    await view.world('release', 'timeline.sendAttachment');
    // What was not handed over goes on once its account is shown again.
    await toAccount(composer, view, 'Robin Vale', 'Attic');
    const [first, , ...rest] = await eventuallyLast(
      () => senders(composer),
      ([, , text]) => text === 'From Robin'
    );
    const robin = '@robin:example.org';
    assert.deepEqual(first, [robin, ATTIC, 'a.txt']);
    // Under the ID it had: the send queue takes the first one only once.
    assert.deepEqual(rest, [
      [robin, ATTIC, 'a.txt'],
      [robin, ATTIC, 'b.txt'],
      [robin, ATTIC, 'From Robin'],
    ]);
    const asked = await view.asked('timeline.sendAttachment');
    assert.equal(asked[0].txnId, asked[1].txnId);
  });

  check('files read slowly go to the room they were given to', {}, async (composer, view) => {
    await composer.open('Attic');
    await composer.holdReading();
    await composer.attach(words('attic.txt'));
    await view.openRoom('Trail Notes');
    await composer.open('Trail Notes');
    await composer.letRead();
    await composer.page.waitForTimeout(300);
    assert.equal(await composer.board.count(), 0);
    await composer.write('For the trail');
    await composer.send();
    await composer.sent([TRAIL, 'For the trail']);
    await composer.open('Attic');
    await composer.has('attic.txt');
    await composer.send();
    await composer.sent([TRAIL, 'For the trail'], [ATTIC, 'attic.txt']);
  });

  check('and are waited for by who is back in it by then', {}, async (composer) => {
    await composer.open('Attic');
    await composer.write('With it');
    await composer.holdReading();
    await composer.attach(words('attic.txt'));
    await composer.open('Trail Notes');
    await composer.open('Attic');
    await composer.holds('With it');
    await composer.send();
    await composer.page.waitForTimeout(300);
    assert.deepEqual(await composer.went(), []);
    await composer.letRead();
    await composer.sent([ATTIC, 'attic.txt']);
    assert.equal((await composer.file(0)).content.body, 'With it');
    await composer.holds('');
  });

  check(
    'a picture is compressed on while its room is left',
    COMPRESSING,
    async (composer, view) => {
      await composer.open('Attic');
      await composer.attach(NOISE());
      await composer.board.waitFor();
      await view.openRoom('Trail Notes');
      await composer.open('Trail Notes');
      assert.equal(await composer.board.count(), 0);
      await composer.page.waitForTimeout(500);
      await composer.open('Attic');
      await composer
        .card('large.jpg')
        .getByText(/^Compressed · /)
        .waitFor();
      await composer.send();
      await composer.sent([ATTIC, 'large.jpg']);
    }
  );

  check('a reload keeps what waits in other rooms', inHarbor, async (composer, view) => {
    await composer.open('Harbor Plans');
    await view.press('High tide is at noon', 'Reply');
    await quote(view).waitFor();
    await composer.write('For the harbor');
    await composer.open('Attic');
    await composer.page.reload();
    await composer.open('Attic');
    await composer.holds('');
    await composer.open('Harbor Plans');
    await composer.holds('For the harbor');
    await quote(view).waitFor();
    await composer.send();
    await eventually(
      async () => (await composer.texts()).map(({ replyTo }) => replyTo),
      ['$tides']
    );
    // Sent, it does not come back.
    await composer.page.reload();
    await composer.open('Harbor Plans');
    await composer.holds('');
    assert.equal(await quote(view).count(), 0);
  });

  check(
    'nothing is left written down of what was sent or dropped',
    inHarbor,
    async (composer, view) => {
      const left = () =>
        composer.page.evaluate(() =>
          Object.entries(localStorage).filter(([key]) => key.startsWith('dirac.draft.'))
        );
      await composer.open('Harbor Plans');
      await view.press('High tide is at noon', 'Reply');
      await quote(view).waitFor();
      await composer.write('For the harbor');
      await composer.open('Attic');
      assert.equal((await left()).length, 2);
      await composer.open('Harbor Plans');
      await composer.holds('For the harbor');
      await composer.send();
      await quote(view).waitFor({ state: 'detached' });
      await composer.open('Attic');
      assert.deepEqual(await left(), []);
    }
  );

  check('and what is being written in the open one', {}, async (composer) => {
    const { page } = composer;
    const written = async () =>
      page.evaluate(() =>
        Object.entries(localStorage)
          .filter(([key]) => key.startsWith('dirac.draft.text:'))
          .map(([, text]) => text)
          .join()
      );
    await composer.open('Attic');
    await composer.write('Half a thought');
    await page.reload();
    await composer.open('Attic');
    await composer.holds('Half a thought');
    // It is there once, and goes on from there.
    await page.reload();
    await composer.open('Attic');
    await composer.holds('Half a thought');
    // A page the browser brings back has its words in the box already.
    const turn = (type) =>
      page.evaluate((name) => {
        window.dispatchEvent(new PageTransitionEvent(name, { persisted: true }));
      }, type);
    await turn('pagehide');
    assert.match(await written(), /Half a thought/);
    await turn('pageshow');
    assert.doesNotMatch(await written(), /Half a thought/);
    await composer.holds('Half a thought');
    await composer.send();
    await composer.sent([ATTIC, 'Half a thought']);
    await page.reload();
    await composer.open('Attic');
    await composer.holds('');
  });

  check('the page is not left without a question while files wait', {}, async (composer) => {
    const { page } = composer;
    /** Whether the browser is told to ask before the page goes. */
    const asks = () =>
      page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
    await composer.open('Attic');
    await composer.write('Words are kept');
    assert.equal(await asks(), false);
    await composer.attach(words('a.txt'));
    await composer.has('a.txt');
    assert.equal(await asks(), true);
    // Also from another room, which shows nothing of them.
    await composer.open('Trail Notes');
    assert.equal(await asks(), true);
    await composer.open('Attic');
    await composer.has('a.txt');
    await composer.card('a.txt').getByRole('button', { name: 'Cancel Upload' }).click();
    await eventually(asks, false);
  });

  check('the box does not change while a room opens', {}, async (composer, view) => {
    await composer.open('Attic');
    await view.world('holdRoom', TRAIL);
    // Every look the box has from now on: its buttons, which are off, and its words.
    const seen = await view.page.evaluateHandle((room) => {
      const looks = [''];
      let opened = false;
      const look = () => {
        // What the room allows is known a moment after its box is there.
        const title = document.querySelector('[data-testid="room-title"]')?.textContent;
        if (!opened && title === 'Trail Notes') {
          opened = true;
          setTimeout(() => window.world.releaseRoom(room), 200);
        }
        const box = document.querySelector('[data-testid="room-composer"]');
        // The words of a new box come a moment after it.
        const words = box?.querySelector('[data-slate-placeholder]')?.textContent;
        const now = [
          words ?? looks.at(-1)?.split(', ')[0],
          ...Array.from(box?.querySelectorAll('button') ?? [], (button) =>
            [
              button.getAttribute('aria-label'),
              button.disabled || button.getAttribute('aria-disabled') === 'true' ? 'off' : 'on',
            ].join(' ')
          ),
        ].join(', ');
        if (looks.at(-1) !== now) looks.push(now);
        requestAnimationFrame(look);
      };
      look();
      return looks;
    }, TRAIL);
    await view.openRoom('Trail Notes');
    await eventually(() => view.title.innerText(), 'Trail Notes');
    await composer.page.waitForTimeout(700);
    await composer.open('Trail Notes');
    const looks = (await seen.jsonValue()).slice(1);
    assert.equal(looks.length, 1, looks.join(' | '));
    assert.match(looks[0], /^Send a message.*Attach on.*Poll on.*Send on/);
  });

  check('a room whose permissions take long takes words', {}, async (composer, view) => {
    await composer.open('Attic');
    await view.world('holdRoom', TRAIL);
    await view.openRoom('Trail Notes');
    await eventually(() => view.title.innerText(), 'Trail Notes');
    await composer.page.getByText('Write a draft...').waitFor();
    assert.ok(await view.button('Attach').isDisabled());
    await composer.write('Already here');
    await composer.keys.press('Enter');
    await composer.page.waitForTimeout(200);
    assert.deepEqual(await composer.went(), []);
    await composer.holds('Already here');
    await view.world('releaseRoom', TRAIL);
    await composer.open('Trail Notes');
    await composer.holds('Already here');
    await composer.send();
    await composer.sent([TRAIL, 'Already here']);
  });

  check('Enter as a room opens sends once the room takes it', {}, async (composer, view) => {
    await composer.open('Attic');
    await view.world('holdRoom', TRAIL);
    await view.openRoom('Trail Notes');
    // At once: after a second without the permissions the box takes a draft only.
    await eventually(() => view.title.innerText(), 'Trail Notes');
    await composer.box.focus();
    await composer.keys.insertText('Sent at once');
    await composer.keys.press('Enter');
    assert.deepEqual(await composer.went(), []);
    await view.world('releaseRoom', TRAIL);
    await composer.sent([TRAIL, 'Sent at once']);
    await eventually(async () => (await composer.written()).trim(), '');
  });

  check('files given to it meanwhile are attached once it is there', {}, async (composer, view) => {
    await composer.open('Attic');
    await view.world('holdRoom', TRAIL);
    await view.openRoom('Trail Notes');
    await composer.page.getByText('Write a draft...').waitFor();
    await composer.paste([words('pasted.txt')]);
    await composer.drag([words('dropped.txt')], composer.box);
    await composer.page.waitForTimeout(200);
    await view.world('releaseRoom', TRAIL);
    await composer.open('Trail Notes');
    await composer.has('pasted.txt', 'dropped.txt');
    await composer.open('Attic');
    assert.equal(await composer.board.count(), 0);
    await composer.open('Trail Notes');
    await composer.send();
    await composer.sent([TRAIL, 'pasted.txt'], [TRAIL, 'dropped.txt']);
  });

  check('a room that no longer lets one write keeps the words', {}, async (composer, view) => {
    await composer.open('Attic');
    await composer.write('Not sent yet');
    await composer.attach(words('a.txt'));
    await composer.has('a.txt');
    const level = (needed) =>
      view.world(
        'change',
        ATTIC,
        {},
        {
          powerLevels: { users: {}, users_default: 0, events_default: needed, state_default: 50 },
          ownPowerLevel: 0,
        }
      );
    await level(50);
    await composer.page.getByText('You do not have permission to post in this room').waitFor();
    assert.equal(await composer.board.count(), 0);
    await level(0);
    await composer.open('Attic');
    await composer.holds('Not sent yet');
    await composer.has('a.txt');
  });
});

/** What `read` gives once its last entry is the one meant. */
async function eventuallyLast(read, meant) {
  let found = [];
  await eventually(async () => {
    found = await read();
    return found.length > 0 && meant(found.at(-1));
  }, true);
  return found;
}
