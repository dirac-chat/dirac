// The suggestions of the message box: what "@", "#", ":" and "/" offer and in
// which order, how a suggestion is taken with the pointer and the keys, and
// how the list goes away.

import assert from 'node:assert/strict';
import { eventually, textEditorSuite } from './support/textEditor.mjs';

/** Writes on an empty box, as a person does, and waits for the suggestions. */
const write = async (editor, text, heading) => {
  await editor.fill([['p', '']]);
  await editor.type(text);
  if (heading) await editor.offers(heading);
};

/** Waits until the rows start with these names. */
const first = (editor, names, what) =>
  eventually(async () => (await editor.names()).slice(0, names.length), names, what);

/** Waits until the rows are these and no more. */
const only = (editor, names, what) => eventually(() => editor.names(), names, what);

await textEditorSuite((check) => {
  check('each sign brings its own list, at the start of any word', {}, async (editor) => {
    for (const [sign, heading] of [
      ['@', 'Mentions'],
      ['#', 'Rooms'],
      [':', 'Emojis'],
      ['/', 'Commands'],
    ]) {
      await write(editor, sign, heading);
      await write(editor, `some words ${sign}`, heading);
      await editor.press('Space');
      await editor.offersNothing();
      await write(editor, `one`);
      await editor.press('Shift+Enter');
      await editor.type(sign);
      await editor.offers(heading);
      // Within a word it is a sign like any other.
      await write(editor, `a${sign}`);
      await editor.type('b');
      await editor.offersNothing();
    }
  });

  check('people of the room are offered, but none who left', {}, async (editor) => {
    await write(editor, '@', 'Mentions');
    const rows = await editor.rows();
    assert.equal(rows.length, 20);
    const shown = rows.map((lines) => lines.filter((line) => line.length > 1));
    assert.deepEqual(shown.slice(0, 7), [
      ['Robin Vale', '@robin:example.org'],
      ['Ada Quill', '@ada:example.org'],
      ['Bram Tenfold', '@bram:example.org'],
      ['Zoë', '@adrian:example.net'],
      // Without a name of their own they go by their user name.
      ['nameless', '@nameless:example.org'],
      // Someone invited can be mentioned.
      ['Edda Finch', '@edda:example.org'],
      ['Guest 0', '@guest0:example.org'],
    ]);
    // Someone who left or is banned is no longer known here.
    for (const [text, unknown] of [
      ['@gone', '@gone:example.org'],
      ['@out', '@out:example.org'],
    ]) {
      await write(editor, text, 'Mentions');
      await only(editor, [unknown]);
    }
  });

  check('a person is found by a part of their name or user name', {}, async (editor) => {
    await write(editor, '@tenf', 'Mentions');
    await only(editor, ['Bram Tenfold']);
    await write(editor, '@NAMEL', 'Mentions');
    await only(editor, ['nameless']);
    // The server counts once a colon is written.
    await write(editor, '@example', 'Mentions');
    await only(editor, ['@example:example.org']);
    await write(editor, '@ada:exam', 'Mentions');
    await only(editor, ['Ada Quill']);
    await write(editor, '@@bram', 'Mentions');
    await only(editor, ['Bram Tenfold']);
    // The names that start with the text come before the others.
    await write(editor, '@b', 'Mentions');
    await only(editor, ['Bram Tenfold', 'Robin Vale']);
  });

  check('a name that looks like a user ID is found as well', {}, async (editor) => {
    await editor.call('addMember', '@casshern:example.org', 'Re:Animator');
    await editor.call('addMember', '@dee:example.org', '@dot');
    for (const [text, name, id] of [
      ['@re:an', 'Re:Animator', '@casshern:example.org'],
      ['@casshern:ex', 'Re:Animator', '@casshern:example.org'],
      ['@@do', '@dot', '@dee:example.org'],
      ['@@dee', '@dot', '@dee:example.org'],
    ]) {
      await write(editor, text, 'Mentions');
      await only(editor, [name]);
      await editor.press('Tab');
      await editor.has([['p', `[mention ${id}] `]]);
    }
  });

  check(
    'who asked to join is offered, and stays one person whatever the name',
    {},
    async (editor) => {
      await editor.call('addMember', '@knock:example.org', 'room', 'knocked');
      await editor.field.click();
      await editor.type('@knock');
      await editor.offers('Mentions');
      await eventually(() => editor.names(), ['room']);
      await editor.press('Tab', 'Enter');
      const [message] = await editor.sent(1);
      // Not everyone in the room, though it reads the same.
      assert.match(message.formatted_body, />@room<\/a>$/);
      assert.deepEqual(message['m.mentions'], { user_ids: ['@knock:example.org'] });
    }
  );

  check('who spoke last comes first, and stays put while the list is open', {}, async (editor) => {
    await editor.call('setRecency', [
      { userId: '@guest7:example.org', spoke: 50 },
      { userId: '@bram:example.org', spoke: 10, mentioned: 90 },
    ]);
    await write(editor, '@', 'Mentions');
    await first(editor, ['Bram Tenfold', 'Guest 7', 'Robin Vale', 'Ada Quill']);
    await editor.call('setRecency', [{ userId: '@ada:example.org', spoke: 200 }]);
    await editor.page.waitForTimeout(200);
    await first(editor, ['Bram Tenfold', 'Guest 7'], 'nothing moves under the pointer');
    await editor.type('a');
    await first(editor, ['Ada Quill'], 'the next letter takes the new order');
  });

  check('a list that is open keeps its place while the room changes', {}, async (editor) => {
    await write(editor, '@guest1', 'Mentions');
    // The list opens at the sign and follows the letters after it.
    await eventually(
      async () => (await editor.names()).every((name) => name.startsWith('Guest 1')),
      true,
      'the list is that of the whole word'
    );
    const before = await editor.names();
    await editor.page.evaluate(() => {
      Object.assign(window, { menusGone: 0 });
      const menu = document.querySelector('[data-autocomplete-menu]');
      new MutationObserver(() => {
        if (!menu.isConnected || !menu.querySelector('button')) {
          Object.assign(window, { menusGone: 1 });
        }
      }).observe(document.body, { childList: true, subtree: true });
    });
    await editor.call('addMember', '@guest1a:example.org', 'Guest 1a');
    await eventually(async () => (await editor.names()).includes('Guest 1a'), true);
    assert.deepEqual(
      (await editor.names()).filter((name) => name !== 'Guest 1a'),
      before
    );
    assert.equal(await editor.page.evaluate(() => Reflect.get(window, 'menusGone')), 0);
  });

  check('a mention takes the place of what was typed', {}, async (editor) => {
    await write(editor, 'Hi @bra', 'Mentions');
    await editor.menu.getByRole('button', { name: /Bram Tenfold/ }).click();
    await editor.has([['p', 'Hi [mention @bram:example.org] ']]);
    await editor.offersNothing();
    await editor.focused();
    // The caret stands after the space.
    await editor.type('there');
    await editor.has([['p', 'Hi [mention @bram:example.org] there']]);
    const mention = editor.field.getByText('@Bram Tenfold', { exact: true });
    await mention.waitFor();
    const [{ children }] = await editor.call('children');
    assert.equal(children[1].name, '@Bram Tenfold');
    assert.equal(children[1].highlight, false);
    // Only the word before the caret goes, not what follows it.
    await editor.fill([['p', '@bra tail']], [0, 0], 3);
    await editor.type('a');
    await editor.press('Backspace');
    await editor.offers('Mentions');
    await editor.press('Tab');
    await editor.has([['p', '[mention @bram:example.org] a tail']]);
  });

  check('Tab never takes what was found for a shorter text', {}, async (editor) => {
    await editor.call('addCrowd');
    await write(editor, '@gu', 'Mentions');
    await eventually(async () => (await editor.names())[0]?.startsWith('Gu'), true);
    // The search through so many is still under way at the first Tab.
    await editor.type('y');
    await editor.press('Tab');
    await editor.has([['p', '[mention @guy:example.org] ']]);
  });

  check('one’s own mention and the whole room’s are marked', {}, async (editor) => {
    await write(editor, '@robin', 'Mentions');
    await editor.press('Tab');
    await editor.type('@room');
    await editor.offers('Mentions');
    // The whole room comes first, for exactly this word.
    await first(editor, ['@room']);
    await editor.press('Tab');
    await editor.has([['p', '[mention @robin:example.org] [mention #hall:example.org] ']]);
    const pieces = (await editor.call('children'))[0].children.filter(({ type }) => type);
    assert.deepEqual(
      pieces.map(({ name, highlight }) => [name, highlight]),
      [
        ['@Robin Vale', true],
        ['@room', true],
      ]
    );
    await write(editor, '@roo', 'Mentions');
    await only(editor, ['@roo:example.org']);
  });

  check('someone not in the room can be mentioned by their user ID', {}, async (editor) => {
    for (const [text, id] of [
      ['@nobody', '@nobody:example.org'],
      ['@nobody:', '@nobody:example.org'],
      ['@nobody:example.net', '@nobody:example.net'],
    ]) {
      await write(editor, text, 'Mentions');
      await only(editor, [id]);
      await editor.press('Tab');
      await editor.has([['p', `[mention ${id}] `]]);
      const [{ children }] = await editor.call('children');
      assert.equal(children[1].name, id);
    }
  });

  check('rooms are offered, the one written in last first', {}, async (editor) => {
    await write(editor, '#', 'Rooms');
    const rows = await editor.rows();
    assert.equal(rows.length, 20);
    assert.deepEqual(rows.slice(0, 4), [
      ['Town Hall', '#hall:example.org'],
      ['Garden Club', '#garden:example.org'],
      ['Attic'],
      ['Shed 0', '#shed0:example.org'],
    ]);
    // By name and by address, direct chats too.
    await write(editor, '#GARD', 'Rooms');
    await only(editor, ['Garden Club']);
    await write(editor, '#ashby', 'Rooms');
    await only(editor, ['Dov Ashby']);
    await write(editor, '#garden:', 'Rooms');
    await editor.press('Tab');
    await editor.has([['p', '[mention #garden:example.org] ']]);
    let [{ children }] = await editor.call('children');
    assert.equal(children[1].name, '#Garden Club');
    assert.equal(children[1].highlight, false);
    assert.equal(children[1].viaServers, undefined);
    // The room written in is marked, as a mention of oneself is.
    await write(editor, '#town', 'Rooms');
    await only(editor, ['Town Hall']);
    await editor.press('Tab');
    await editor.has([['p', '[mention #hall:example.org] ']]);
    [{ children }] = await editor.call('children');
    assert.equal(children[1].highlight, true);
  });

  check('a room not known can be linked by its address', {}, async (editor) => {
    for (const [text, alias] of [
      ['#zzz', '#zzz:example.org'],
      ['#zzz:', '#zzz:example.org'],
      ['#zzz:example.net', '#zzz:example.net'],
    ]) {
      await write(editor, text, 'Rooms');
      await only(editor, [alias]);
      await editor.press('Tab');
      await editor.has([['p', `[mention ${alias}] `]]);
      const [{ children }] = await editor.call('children');
      assert.equal(children[1].name, alias);
    }
  });

  check('a room of which nothing is known yet is linked by its ID', {}, async (editor) => {
    await editor.call('addUnknownRoom', '!cellar:example.org');
    await write(editor, '#unknown', 'Rooms');
    await only(editor, ['Unknown Room']);
    await editor.press('Tab');
    await editor.has([['p', '[mention !cellar:example.org] ']]);
    const [{ children }] = await editor.call('children');
    assert.equal(children[1].name, '!cellar:example.org');
  });

  check('a room without an address is linked with its servers', {}, async (editor) => {
    const servers = async () => (await editor.call('children'))[0].children[1]?.viaServers;
    const asked = () =>
      editor.page.evaluate(() =>
        window.mockBackend
          .calls()
          .filter(({ method }) => method === 'room.via')
          .map(({ params }) => /** @type {{ roomId: string }} */ (params).roomId)
      );
    // They are asked for as it is offered, so that the mention has them at once.
    await write(editor, '#attic', 'Rooms');
    await only(editor, ['Attic']);
    await eventually(async () => (await asked()).includes('!attic:example.org'), true);
    await editor.drawn();
    await editor.press('Tab');
    assert.deepEqual(await servers(), ['example.org', 'example.net']);
    await editor.has([['p', '[mention !attic:example.org] ']]);
    // One with an address is never asked about.
    assert.ok((await asked()).every((id) => !/hall|garden|shed/.test(id)));
  });

  check('servers that answer late join the mention, without a step to undo', {}, async (editor) => {
    const servers = async () => (await editor.call('children'))[0].children[1]?.viaServers;
    await editor.call('holdVia');
    await write(editor, '#attic', 'Rooms');
    await editor.press('Tab');
    await editor.has([['p', '[mention !attic:example.org] ']]);
    assert.equal(await servers(), undefined);
    await editor.call('answerVia');
    await eventually(servers, ['example.org', 'example.net']);
    // One step back is the word that was typed, not the mention without them.
    await editor.press('Control+z');
    await editor.has([['p', '#attic']]);
  });

  check('emoji are offered by what one sends most, then by name', {}, async (editor) => {
    await write(editor, ':', 'Emojis');
    await only(editor, [':wave:', ':seedling:']);
    await write(editor, ':seedl', 'Emojis');
    await only(editor, [':seedling:']);
    await editor.press('Tab');
    await editor.has([['p', '[emoji 🌱] ']]);
    // An emoji of the room's pack shows as its picture.
    await write(editor, ':hallw', 'Emojis');
    await only(editor, [':hallwave:']);
    await editor.menu.getByRole('img', { name: 'hallwave' }).waitFor();
    await editor.press('Tab');
    await editor.has([['p', '[emoji mxc://example.org/hallwave] ']]);
    await editor.field.getByRole('img', { name: 'hallwave' }).waitFor();
    await editor.press('Enter');
    const [message] = await editor.sent(1);
    assert.equal(message.body, ':hallwave:');
    assert.match(
      message.formatted_body,
      /^<img data-mx-emoticon src="mxc:\/\/example.org\/hallwave"/
    );
    // Two packs with the same one offer it twice.
    await write(editor, ':twinl', 'Emojis');
    await only(editor, [':twinleaf:', ':twinleaf:']);
    // Never more than 20.
    await write(editor, ':a', 'Emojis');
    await eventually(async () => (await editor.names()).length, 20);
  });

  check('with nothing to offer there is no list', { few: true }, async (editor) => {
    // The emoji are loaded when they are first asked for.
    await write(editor, ':seedl', 'Emojis');
    for (const text of [':', ':zzzz', '/zzzz']) {
      await write(editor, text);
      await editor.page.waitForTimeout(400);
      await editor.offersNothing();
      await editor.has([['p', text]]);
      // It is sent as it was typed.
      if (text !== ':') continue;
      await editor.press('Enter');
      assert.equal((await editor.sent(1))[0].body, ':');
    }
    // Alone in the room, one is still there to mention, and so is the room.
    await write(editor, '@', 'Mentions');
    await only(editor, ['Robin Vale']);
    await write(editor, '#', 'Rooms');
    await only(editor, ['Town Hall']);
  });

  check('commands are offered with what they do', {}, async (editor) => {
    await write(editor, '/', 'Commands');
    const rows = await editor.rows();
    assert.deepEqual(
      rows.map(([name]) => name),
      [
        ...['/me', '/notice', '/shrug', '/tableflip', '/unflip', '/startdm', '/join', '/leave'],
        ...['/invite', '/disinvite', '/kick', '/ban', '/unban', '/ignore', '/unignore'],
        ...['/myroomnick', '/myroomavatar', '/converttodm', '/converttoroom', '/delete', '/acl'],
        '/poll',
      ]
    );
    assert.ok(rows.every((lines) => lines.length === 2 && lines[1].length > 5));
    assert.deepEqual(rows[0], ['/me', 'Send action message']);
    await write(editor, '/ban', 'Commands');
    await only(editor, ['/ban', '/unban']);
    await editor.press('Tab');
    await editor.has([['p', '[command ban] ']]);
    // A poll is offered only where the account may start one.
    await editor.call('allowPolls', false);
    await write(editor, '/', 'Commands');
    await eventually(async () => (await editor.names()).includes('/poll'), false);
    await editor.call('allowPolls', true);
    await eventually(async () => (await editor.names()).includes('/poll'), true);
  });

  check('a command that starts the message is marked, any other is not', {}, async (editor) => {
    const look = (name) =>
      editor.field
        .getByText(name, { exact: true })
        .evaluate((element) => getComputedStyle(element).backgroundColor);
    const active = await editor.call('themeValue', 'Warning.Container');
    await write(editor, '/me', 'Commands');
    await editor.press('Tab');
    await editor.type('/shrug');
    await editor.offers('Commands');
    await editor.press('Tab');
    await editor.has([['p', '[command me] [command shrug] ']]);
    assert.equal(await look('/me'), active);
    assert.equal(await look('/shrug'), 'rgba(0, 0, 0, 0)');
  });

  check(
    'the arrows go through the list, and Enter, Space and Tab take from it',
    {},
    async (editor) => {
      for (const [keys, taken] of /** @type {[string[], number][]} */ ([
        [['Tab'], 0],
        [['ArrowDown', 'Enter'], 0],
        [['ArrowDown', 'ArrowDown', 'Enter'], 1],
        [['ArrowDown', 'ArrowDown', 'ArrowUp', 'Space'], 0],
        [['ArrowDown', 'ArrowDown', 'Tab'], 1],
        // Round the ends: up from the box is the last.
        [['ArrowUp', 'Enter'], 19],
        [['ArrowUp', 'ArrowDown', 'Enter'], 0],
        [['ArrowDown', 'ArrowDown', 'Shift+Tab', 'Enter'], 0],
      ])) {
        await write(editor, '@guest', 'Mentions');
        await eventually(async () => (await editor.names()).length, 20);
        const names = await editor.names();
        await editor.press(...keys);
        await editor.offersNothing();
        const [{ children }] = await editor.call('children');
        assert.equal(children[1]?.name, `@${names[taken]}`, keys.join(', '));
        await editor.focused();
      }
    }
  );

  check('Enter in the box sends what was typed, not what is offered', {}, async (editor) => {
    await write(editor, '@bra', 'Mentions');
    await editor.press('Enter');
    assert.equal((await editor.sent(1))[0].body, '@bra');
    await editor.has([['p', '']]);
  });

  check('Escape closes the list and leaves the words', {}, async (editor) => {
    for (const keys of [['Escape'], ['ArrowDown', 'Escape']]) {
      await write(editor, 'Hi @guest', 'Mentions');
      await editor.press(...keys);
      await editor.offersNothing();
      await editor.focused();
      await editor.has([['p', 'Hi @guest']]);
      // The next letter brings it back.
      await editor.type('1');
      await editor.offers('Mentions');
    }
  });

  check(
    'a press elsewhere closes the list, and the box is written in again',
    {},
    async (editor) => {
      await write(editor, '@guest', 'Mentions');
      await editor.page.mouse.click(600, 60);
      await editor.offersNothing();
      await editor.focused();
      await editor.has([['p', '@guest']]);
    }
  );

  check(
    'a press beside the box while it is drawn does not keep the focus away',
    {},
    async (editor) => {
      await editor.fill([['p', 'one']]);
      // The press comes between the box setting the caret and being done with it.
      await editor.page.evaluate(() => {
        const { setBaseAndExtent } = Selection.prototype;
        Selection.prototype.setBaseAndExtent = function setAndPress(...range) {
          Selection.prototype.setBaseAndExtent = setBaseAndExtent;
          setBaseAndExtent.apply(this, range);
          /** @type {HTMLElement} */ (document.activeElement).blur();
        };
      });
      const start = { path: [0, 0], offset: 1 };
      await editor.call('select', start, start);
      await eventually(() => editor.hasFocus(), false, 'the press took the focus');
      await editor.drawn();
      await editor.call('focus');
      await editor.focused();
    }
  );

  check('an input method keeps Tab and the arrows under an open list', {}, async (editor) => {
    await editor.field.click();
    for (const [sign, heading] of [
      ['@ad', 'Mentions'],
      ['#ga', 'Rooms'],
      [':wa', 'Emojis'],
      ['/no', 'Commands'],
    ]) {
      await editor.fill([['p', '']]);
      await editor.type(sign);
      await editor.offers(heading);
      for (const key of ['Tab', 'ArrowDown', 'ArrowUp', 'Escape']) {
        // Safari says so by the key's code alone.
        for (const isComposing of [true, false]) {
          await editor.field.evaluate(
            (element, fields) =>
              element.dispatchEvent(
                new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...fields })
              ),
            // A real key has both numbers; not every browser fills in the other.
            { key, code: key, keyCode: 229, which: 229, isComposing }
          );
          await editor.drawn();
          assert.ok(await editor.hasFocus(), `${key} leaves the box`);
          await editor.has([['p', sign]], `${key} takes a suggestion`);
          await editor.offers(heading);
        }
      }
      // The key itself still does what it did.
      await editor.press('ArrowDown');
      assert.equal(await editor.hasFocus(), false);
      await editor.press('Escape');
      await editor.focused();
    }
  });

  check('pressing a suggestion never takes the focus from the box', {}, async (editor) => {
    await write(editor, '@guest', 'Mentions');
    await editor.field.evaluate((element) => {
      Object.assign(window, { left: 0 });
      element.addEventListener('blur', () => {
        Object.assign(window, { left: 1 });
      });
    });
    await editor.menu.getByRole('button').nth(2).click();
    await editor.offersNothing();
    await editor.focused();
    assert.equal(await editor.page.evaluate(() => Reflect.get(window, 'left')), 0);
  });

  for (const view of ['room', 'edit']) {
    check(`a quick Tab takes what the whole word asks for: ${view}`, { view }, async (editor) => {
      const { keyboard } = editor.page;
      const { field } = editor;
      await field.click();
      await editor.press('Control+End');
      await editor.type(' ');
      for (const [sign, heading, letters, name] of [
        ['@', 'Mentions', 'bram', '@Bram Tenfold'],
        ['#', 'Rooms', 'ga', '#Garden Club'],
      ]) {
        await editor.type(sign);
        await editor.offers(heading);
        // Whom or what there is to offer is known.
        await eventually(async () => (await editor.names()).length > 1, true, 'all are offered');
        // Each key goes down before the one before it is let go.
        for (const letter of letters) await keyboard.down(letter);
        await keyboard.down('Tab');
        for (const key of [...letters, 'Tab']) await keyboard.up(key);
        await editor.offersNothing();
        await field.getByText(name, { exact: true }).waitFor();
        // No letter is left behind it.
        await editor.type('.');
        await eventually(
          async () =>
            (await field.innerText()).replace(/[\s\u00a0\ufeff]+/g, ' ').includes(`${name} .`),
          true,
          `${name} stands alone`
        );
        await editor.type(' ');
        assert.ok(await editor.hasFocus());
      }
    });
  }

  check('a text the app puts in opens no list, a key in it does', {}, async (editor) => {
    await editor.page.evaluate(() => {
      const key = '"@robin:example.org" ["!hall:example.org",null,null]';
      const text = [{ type: 'paragraph', children: [{ text: 'Hi @bra' }] }];
      localStorage.setItem(`dirac.draft.text:${key}`, JSON.stringify(text));
    });
    await editor.page.reload();
    await editor.has([['p', 'Hi @bra']]);
    await editor.drawn();
    await editor.offersNothing();
    await editor.call('focus');
    await editor.focused();
    await editor.type('m');
    await editor.offers('Mentions');
    // Closed, it stays so until something changes.
    await editor.press('Escape');
    await editor.offersNothing();
    await editor.press('Shift');
    await editor.drawn();
    await editor.offersNothing();
    await editor.press('Backspace');
    await editor.offers('Mentions');
  });

  check('taking a suggestion can be undone', {}, async (editor) => {
    await write(editor, 'Hi @bra', 'Mentions');
    await editor.press('Tab');
    await editor.has([['p', 'Hi [mention @bram:example.org] ']]);
    await editor.press('Control+z');
    await editor.has([['p', 'Hi @bra']]);
  });

  check('a suggestion leaves the emoji or mention before its word alone', {}, async (editor) => {
    const words = [
      ['@bra', 'Mentions', '[mention @bram:example.org]'],
      ['#gard', 'Rooms', '[mention #garden:example.org]'],
      [':seedl', 'Emojis', '[emoji 🌱]'],
      ['/shru', 'Commands', '[command shrug]'],
    ];
    for (const before of ['[emoji 🌼]', 'Hi [mention @ada:example.org]', 'Hi[emoji 🌼]']) {
      for (const kind of ['p', 'h1', 'ul']) {
        for (const [word, heading, piece] of words) {
          await editor.fill([[kind, before]]);
          await editor.type(word);
          await editor.offers(heading);
          if (kind === 'ul') await editor.menu.getByRole('button').first().click();
          else await editor.press('Tab');
          await editor.has([[kind, `${before}${piece} `]], `${word} behind ${before} in ${kind}`);
          await editor.press('Control+z');
          await editor.has([[kind, `${before}${word}`]], 'one undo brings the word back');
        }
      }
    }
  });

  check('a mention goes with one press, from either side', {}, async (editor) => {
    await write(editor, 'Hi @bra', 'Mentions');
    await editor.press('Tab', 'Backspace');
    await editor.has([['p', 'Hi [mention @bram:example.org]']]);
    await editor.press('Backspace');
    await editor.has([['p', 'Hi ']]);
    await editor.focused();
  });

  // An on-screen keyboard that keeps the word in composition, as many do on
  // Android: the page hears of no key.
  for (const view of ['room', 'edit']) {
    check(
      `a word an on-screen keyboard is still composing brings its list in the ${view} box`,
      { view, device: 'phone', chromium: 'composition as an input method does it' },
      async (editor) => {
        const devtools = await editor.context.newCDPSession(editor.page);
        const compose = (text) =>
          devtools.send('Input.imeSetComposition', {
            text,
            selectionStart: text.length,
            selectionEnd: text.length,
          });
        const commit = (text) => devtools.send('Input.insertText', { text });
        const take = async () => {
          const row = editor.menu.getByRole('button').first();
          // The list over the edit box has no room on this page.
          if (view === 'room') await row.tap();
          else await row.evaluate((button) => button.click());
        };
        for (const [word, heading, piece] of [
          ['@bra', 'Mentions', '[mention @bram:example.org]'],
          ['#gard', 'Rooms', '[mention #garden:example.org]'],
          [':seedl', 'Emojis', '[emoji 🌱]'],
          ['/shru', 'Commands', '[command shrug]'],
        ]) {
          // An edit cannot become a command.
          if (view === 'edit' && word[0] === '/') continue;
          for (const line of ['', 'one']) {
            const before = line ? [['p', line]] : [];
            // Slate takes a moment (25 ms) to be done with the word before.
            await editor.page.waitForTimeout(100);
            await editor.fill([...before, ['p', '']]);
            for (let end = 1; end <= word.length; end += 1) {
              await compose(word.slice(0, end));
              await editor.offers(heading);
            }
            await eventually(async () => (await editor.names()).length, 1, word);
            // Shorter again, and with nothing left of it.
            await compose(word.slice(0, 1));
            await eventually(async () => (await editor.names()).length > 1, true, 'all again');
            await compose('');
            await editor.offersNothing();
            await compose(word);
            await eventually(async () => (await editor.names()).length, 1, word);
            await take();
            await editor.has([...before, ['p', `${piece} `]]);
            await editor.offersNothing();
            // What is written next goes behind it.
            await compose('so');
            await commit('so ');
            await editor.has([...before, ['p', `${piece} so `]]);
            // And a second one behind that.
            await compose(word);
            await eventually(async () => (await editor.names()).length, 1, word);
            await take();
            await compose('on');
            await commit('on');
            await editor.has([...before, ['p', `${piece} so ${piece} on`]]);
          }
        }
        // The space that ends the word closes the list.
        await editor.page.waitForTimeout(100);
        await editor.fill([['p', '']]);
        await compose('@b');
        await editor.offers('Mentions');
        await commit('@b ');
        await editor.offersNothing();
        await editor.has([['p', '@b ']]);
      }
    );
  }

  check(
    'a first word still being composed is told of, sent and kept',
    { device: 'phone', chromium: 'composition as an input method does it' },
    async (editor) => {
      const devtools = await editor.context.newCDPSession(editor.page);
      const compose = (text) =>
        devtools.send('Input.imeSetComposition', {
          text,
          selectionStart: text.length,
          selectionEnd: text.length,
        });
      await editor.fill([['p', '']]);
      await compose('Hello');
      await eventually(() => editor.call('typing'), [true], 'others see that something is written');
      await editor.button('Send').tap();
      assert.equal((await editor.sent(1))[0].body, 'Hello');
      await editor.has([['p', '']]);
      await devtools.send('Input.insertText', { text: 'Well ' });
      await compose('done');
      await editor.button('Send').tap();
      assert.equal((await editor.sent(2))[1].body, 'Well done');
      await editor.has([['p', '']]);
      await eventually(() => editor.shownText(), '', 'nothing of it is left on the page');
      // Written and deleted again, it is not there again.
      await compose('no');
      await compose('');
      await editor.page.reload();
      await editor.field.waitFor();
      await editor.drawn();
      await editor.has([['p', '']]);
      await editor.call('focus');
      await compose('@bra');
      await editor.offers('Mentions');
      await editor.page.reload();
      await editor.field.waitFor();
      await editor.has([['p', '@bra']]);
      await editor.drawn();
      await editor.offersNothing();
    }
  );

  check(
    'a list closed over a word in composition stays closed as the word ends',
    { device: 'phone', chromium: 'composition as an input method does it' },
    async (editor) => {
      const devtools = await editor.context.newCDPSession(editor.page);
      const compose = (text) =>
        devtools.send('Input.imeSetComposition', {
          text,
          selectionStart: text.length,
          selectionEnd: text.length,
        });
      await editor.fill([['p', '']]);
      await compose('@b');
      await editor.offers('Mentions');
      // A press beside the list, before the input method hears of it and ends
      // the word; an Escape would be the input method's own.
      await editor.page.evaluate(() => {
        document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      });
      await editor.offersNothing();
      await devtools.send('Input.insertText', { text: '@b' });
      await editor.has([['p', '@b']]);
      await editor.page.waitForTimeout(200);
      await editor.offersNothing();
      // The next letter asks again.
      await compose('r');
      await editor.offers('Mentions');
    }
  );

  check(
    'words still in composition make room for an edit, and come back',
    { device: 'phone', chromium: 'composition as an input method does it' },
    async (editor) => {
      const devtools = await editor.context.newCDPSession(editor.page);
      await editor.fill([['p', '']]);
      // Dictation composes whole phrases, with the space behind them.
      await devtools.send('Input.imeSetComposition', {
        text: 'on my way ',
        selectionStart: 10,
        selectionEnd: 10,
      });
      await eventually(() => editor.call('typing'), [true]);
      await editor.page.evaluate(() => window.startEdit());
      await editor.has([['ul', 'one', 'two']]);
      await editor.page.waitForTimeout(300);
      await editor.has([['ul', 'one', 'two']]);
      await editor.button('Cancel editing').tap();
      // The words alone: the line keeps the kind of the one that was edited.
      await eventually(
        async () => (await editor.holds()).map((block) => block.slice(1)),
        [['on my way ']]
      );
    }
  );

  check("a command's time is read", { view: 'plain' }, async (editor) => {
    const read = (text) =>
      editor.page.evaluate((value) => window.textEditor.parseTimestampFlag(value), text);
    const DAY = 86_400_000;
    for (const [text, ago] of /** @type {[string, number][]} */ ([
      ['1d', DAY],
      ['2h', DAY / 12],
      ['1.5h', DAY / 16],
      ['5m', 300_000],
      ['30s', 30_000],
    ])) {
      const given = await editor.page.evaluate(
        (value) => Date.now() - window.textEditor.parseTimestampFlag(value),
        text
      );
      assert.ok(Math.abs(given - ago) < 1000, `${text} is ${given} ms ago`);
    }
    for (const wrong of ['', '1', 'd', '1w', '-1d', '1 d', '1D']) {
      assert.equal(await read(wrong), undefined, wrong);
    }
  });
});
