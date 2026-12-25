// What the message box, its suggestions and its toolbar look like: their
// measures, type and colors by the theme's names, in light and dark, on a
// computer, a tablet and a phone, at rest, under the pointer, with the focus,
// pressed and disabled.

import assert from 'node:assert/strict';
import { assertStyles, box, freeBeside, styles } from './support/seen.mjs';
import { DEVICES, eventually, textEditorSuite } from './support/textEditor.mjs';

const THEMES = /** @type {const} */ (['light', 'dark']);
const NAMES = /** @type {(keyof typeof DEVICES)[]} */ (Object.keys(DEVICES));
const NONE = 'rgba(0, 0, 0, 0)';
const OPEN = { settings: { editorToolbar: true } };

/** The colors of the theme by their names. */
const colors = async (editor, ...roles) =>
  Promise.all(roles.map((role) => editor.call('themeValue', role)));

/** The element that paints the box: the first around the field with a color. */
const shellOf = (editor) => editor.page.locator('[data-room-composer] > div').last();

const size = async (locator) => {
  const { width, height } = await box(locator);
  return [width, height];
};

const TEXT = { fontSize: '15px', lineHeight: '22px', fontWeight: '400' };

await textEditorSuite((check) => {
  for (const theme of THEMES) {
    for (const device of NAMES) {
      check(`the empty box: ${theme}, ${device}`, { theme, device }, async (editor) => {
        const { width } = DEVICES[device].viewport;
        const [surface, on] = await colors(
          editor,
          'SurfaceVariant.Container',
          'SurfaceVariant.OnContainer'
        );
        const shell = shellOf(editor);
        await assertStyles('the box', shell, {
          backgroundColor: surface,
          color: on,
          borderRadius: '8px',
          borderTopWidth: '0px',
          overflowX: 'hidden',
        });
        // One line of 22 px with 13 px over and under it.
        assert.deepEqual(await size(shell), [width - 32, 48]);
        const frame = await box(shell);
        const field = await box(editor.field);
        assert.equal(field.left - frame.left, 48, 'the room for the button before the text');
        assert.equal(field.height, 48);
        // The buttons are squares of 32 px, 8 px from the edges and 4 px apart.
        const attach = await box(editor.button('Attach'));
        assert.deepEqual([attach.width, attach.height], [32, 32]);
        assert.deepEqual([attach.left - frame.left, attach.top - frame.top], [8, 8]);
        const send = await box(editor.button('Send'));
        const emoji = await box(editor.button('Emoji'));
        assert.deepEqual([send.width, send.height], [32, 32]);
        assert.equal(frame.right - send.right, 8);
        assert.equal(send.left - emoji.right, 4);
        // The placeholder stands where the first letter will.
        const placeholder = editor.field.getByText('Send a message...', { exact: true });
        await assertStyles('the placeholder', placeholder, {
          ...TEXT,
          color: on,
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        });
        const faded = await placeholder.evaluate((element) => {
          let opacity = 1;
          for (let at = element; !at.hasAttribute('data-slate-editor'); at = at.parentElement) {
            opacity *= Number(getComputedStyle(at).opacity);
          }
          return opacity;
        });
        assert.ok(Math.abs(faded - 0.333) < 0.01, `the placeholder is faded: ${faded}`);
        await editor.fill([['p', 'Hello']]);
        await assertStyles('the text', editor.field.getByText('Hello', { exact: true }), {
          ...TEXT,
          color: on,
        });
        assert.deepEqual(await styles(editor.field, 'outlineStyle'), { outlineStyle: 'none' });
      });
    }
  }

  check('the box grows with its lines, to half the window', {}, async (editor) => {
    const height = async () => (await box(shellOf(editor))).height;
    const bottom = (await box(shellOf(editor))).bottom;
    await editor.fill([
      ['p', 'one'],
      ['p', 'two'],
      ['p', 'three'],
    ]);
    assert.equal(await height(), 26 + 3 * 22);
    assert.equal((await box(shellOf(editor))).bottom, bottom, 'it grows upward');
    // The buttons stay at the first line.
    const { top } = await box(shellOf(editor));
    assert.equal((await box(editor.button('Send'))).top - top, 8);
    await editor.fill(Array.from({ length: 40 }, (_, index) => ['p', `line ${index}`]));
    assert.equal(await height(), 400);
    await editor.page.setViewportSize({ width: 1280, height: 600 });
    await eventually(height, 300);
  });

  check(
    'a box can be given another height and has its places filled',
    { view: 'frame' },
    async (editor) => {
      const place = (name) => editor.page.getByTestId(name);
      const field = await box(editor.field);
      assert.ok((await box(place('top'))).bottom <= field.top);
      assert.ok((await box(place('before'))).right < field.left);
      assert.ok((await box(place('after'))).left > field.right);
      await editor.fill(Array.from({ length: 20 }, (_, index) => ['p', `line ${index}`]));
      const frame = await editor.field.evaluate((element) => {
        const { height } = element.parentElement.getBoundingClientRect();
        return height;
      });
      assert.equal(frame, 100);
      assert.ok((await box(place('bottom'))).top >= (await box(place('top'))).bottom + 100);
    }
  );

  check(
    'without anything beside it the text keeps 13 px from the edges',
    { view: 'plain' },
    async (editor) => {
      await editor.fill([['p', 'Hello']]);
      const padding = await editor.field.evaluate((element) => {
        const { paddingLeft, paddingRight } = getComputedStyle(element);
        return [paddingLeft, paddingRight];
      });
      assert.deepEqual(padding, ['13px', '13px']);
    }
  );

  for (const theme of THEMES) {
    check(`words, formats and pieces: ${theme}`, { view: 'pieces', theme }, async (editor) => {
      const [surface, on, line, active] = await colors(
        editor,
        'SurfaceVariant.Container',
        'SurfaceVariant.OnContainer',
        'SurfaceVariant.ContainerLine',
        'SurfaceVariant.ContainerActive'
      );
      const { field } = editor;
      const words = (text) => field.getByText(text, { exact: true }).first();
      const within = (tag, text) => field.locator(tag).filter({ hasText: text }).first();
      await assertStyles('bold', within('strong', 'bold'), { fontWeight: '700' });
      await assertStyles('italic', within('i', 'italic'), { fontStyle: 'italic' });
      await assertStyles('underlined', within('u', 'underlined'), {
        textDecorationLine: 'underline',
      });
      await assertStyles('struck', within('s', 'struck'), { textDecorationLine: 'line-through' });
      await assertStyles('code', within('p code', 'code'), {
        fontFamily: 'monospace',
        color: on,
        backgroundColor: surface,
        borderTopWidth: '1px',
        borderTopColor: line,
        borderRadius: '4px',
        paddingLeft: '4px',
        paddingRight: '4px',
      });
      const hidden = words('hidden').locator(
        'xpath=ancestor-or-self::span[not(@data-slate-string)][1]'
      );
      // The words to hide are read while they are written.
      await assertStyles('a spoiler', hidden, {
        color: on,
        backgroundColor: active,
        borderRadius: '4px',
        paddingLeft: '4px',
        paddingRight: '4px',
      });

      const all = field.locator('strong').filter({ hasText: 'all' });
      assert.deepEqual(
        await all.evaluate((element) => {
          const tags = [];
          for (let at = element; at.tagName !== 'P'; at = at.parentElement) {
            if (/^(STRONG|I|U|S|CODE)$/.test(at.tagName)) tags.push(at.tagName);
          }
          return tags;
        }),
        ['STRONG', 'I', 'U', 'S', 'CODE']
      );

      // Mentions: of others, and of oneself.
      const [pill, onPill, pillLine] = await colors(
        editor,
        'dirac.MentionPill',
        'dirac.OnMentionPill',
        'dirac.MentionPillLine'
      );
      const shape = {
        fontWeight: '500',
        borderRadius: '4px',
        paddingLeft: '2px',
        paddingRight: '2px',
      };
      for (const name of ['@Ada Quill', '#Attic']) {
        await assertStyles(name, words(name), {
          ...shape,
          color: on,
          backgroundColor: surface,
          boxShadow: `${line} 0px 0px 0px 1px`,
        });
      }
      await assertStyles('oneself', words('@Robin Vale'), {
        ...shape,
        color: onPill,
        backgroundColor: pill,
        boxShadow: `${pillLine} 0px 0px 0px 1px`,
      });
      assert.equal(await words('#Attic').getAttribute('data-via'), 'example.org example.net');

      // The command that starts the message, and one that is only words.
      const [warning, onWarning, warningLine] = await colors(
        editor,
        'Warning.Container',
        'Warning.OnContainer',
        'Warning.ContainerLine'
      );
      await assertStyles('the command run', words('/me'), {
        ...shape,
        color: onWarning,
        backgroundColor: warning,
        boxShadow: `${warningLine} 0px 0px 0px 1px`,
      });
      await assertStyles('another command', words('/shrug'), {
        ...shape,
        color: on,
        backgroundColor: NONE,
        boxShadow: 'none',
      });

      // Emoji are a third larger than the text, drawn or as a picture.
      for (const emoji of [words('🌱'), field.getByRole('img', { name: 'hallwave' })]) {
        const { width, height } = await box(emoji);
        assert.ok(Math.abs(width - 20) < 0.1 && Math.abs(height - 20) < 0.1, `${width}x${height}`);
      }

      // The blocks.
      for (const [level, fontSize, lineHeight, tag] of /** @type {const} */ ([
        ['one', '25px', '30px', 'H2'],
        ['two', '20px', '26px', 'H3'],
        ['three', '18px', '24px', 'H4'],
      ])) {
        const heading = field.getByRole('heading', { name: `Heading ${level}`, exact: true });
        await assertStyles(level, heading, {
          fontSize,
          lineHeight,
          fontWeight: '600',
          marginTop: '16px',
          marginBottom: '8px',
        });
        assert.equal(await heading.evaluate((element) => element.tagName), tag);
      }
      const quote = field.locator('blockquote');
      await assertStyles('a quote', quote, {
        ...TEXT,
        fontStyle: 'italic',
        borderLeftWidth: '4px',
        borderLeftStyle: 'solid',
        borderLeftColor: line,
        paddingLeft: '8px',
        marginTop: '8px',
        marginBottom: '8px',
      });
      assert.equal((await box(quote)).height, 44);
      const code = field.locator('pre');
      await assertStyles('a code block', code, {
        backgroundColor: surface,
        color: on,
        borderTopWidth: '1px',
        borderTopColor: line,
        borderRadius: '4px',
        marginTop: '8px',
        marginBottom: '8px',
      });
      const inCode = field.getByText('let a = 1;', { exact: true });
      await assertStyles('a line of code', inCode, { ...TEXT, fontFamily: 'monospace' });
      assert.equal((await box(inCode)).left - (await box(code)).left, 9);
      for (const tag of ['ol', 'ul']) {
        const list = field.locator(tag);
        await assertStyles(tag, list, {
          paddingLeft: '24px',
          paddingRight: '4px',
          marginTop: '8px',
          marginBottom: '8px',
          listStyleType: tag === 'ol' ? 'decimal' : 'disc',
        });
        assert.equal((await box(list)).height, 44);
      }
      assert.equal((await box(field.getByText('The end', { exact: true }))).height, 19);
    });
  }

  check(
    'a mention the caret is on has a line in the color of the text',
    { view: 'pieces' },
    async (editor) => {
      const [on, line] = await colors(
        editor,
        'SurfaceVariant.OnContainer',
        'SurfaceVariant.ContainerLine'
      );
      const mention = editor.field.getByText('@Ada Quill', { exact: true });
      const shadow = () => mention.evaluate((element) => getComputedStyle(element).boxShadow);
      await editor.field.focus();
      const on1 = { path: [2, 1, 0], offset: 0 };
      await editor.call('select', on1, on1);
      await eventually(shadow, `${on} 0px 0px 0px 1px`);
      // Only while the box has the focus.
      await editor.field.blur();
      await eventually(shadow, `${line} 0px 0px 0px 1px`);
      await editor.field.focus();
      const after = { path: [2, 2], offset: 0 };
      await editor.call('select', after, after);
      await eventually(shadow, `${line} 0px 0px 0px 1px`);
    }
  );

  check('and so have an emoji and a command', { view: 'pieces' }, async (editor) => {
    const [on, onWarning, warningLine] = await colors(
      editor,
      'SurfaceVariant.OnContainer',
      'Warning.OnContainer',
      'Warning.ContainerLine'
    );
    const { field } = editor;
    await field.focus();
    /** @type {[string, number[], import('playwright-core').Locator, string][]} */
    const pieces = [
      ['oneself', [2, 3, 0], field.getByText('@Robin Vale', { exact: true }), on],
      ['an emoji', [2, 7, 0], field.getByText('🌱', { exact: true }), on],
      // The one that the message runs has its own line at all times.
      ['the command run', [0, 1, 0], field.getByText('/me', { exact: true }), warningLine],
      ['another command', [0, 3, 0], field.getByText('/shrug', { exact: true }), onWarning],
    ];
    for (const [name, path, piece, line] of pieces) {
      const at = { path, offset: 0 };
      await editor.call('select', at, at);
      await eventually(
        async () => (await styles(piece, 'boxShadow')).boxShadow,
        `${line} 0px 0px 0px 1px`,
        name
      );
    }
  });

  check('words that run from the right have their dots and lines there', {}, async (editor) => {
    const [hebrew, english] = ['שלום עולם', 'hello'];
    const words = (text) => editor.field.getByText(text, { exact: true }).first();
    for (const kind of ['p', 'h2', 'quote', 'ol', 'ul']) {
      const single = kind === 'p' || kind === 'h2';
      const { left, right } = await box(editor.field);
      await editor.fill([single ? [kind, hebrew] : [kind, hebrew, english]]);
      const shown = await box(words(hebrew));
      assert.ok(right - shown.right < 40, `${kind} starts at the right`);
      const { direction } = await styles(words(hebrew), 'direction');
      assert.equal(direction, 'rtl', kind);
      if (single) continue;
      const tag = kind === 'quote' ? 'blockquote' : kind;
      const block = editor.field.locator(tag);
      // The room for the dots, and the line, are where the words start.
      const { paddingLeft, paddingRight, borderRightWidth } = await styles(
        block,
        'paddingLeft',
        'paddingRight',
        'borderRightWidth'
      );
      assert.deepEqual(
        [paddingLeft, paddingRight, borderRightWidth],
        kind === 'quote' ? ['0px', '8px', '4px'] : ['4px', '24px', '0px'],
        kind
      );
      assert.ok(right - (await box(words(english))).right < 40, `the next line of ${kind} too`);
      await editor.fill([[kind, english, hebrew]]);
      assert.ok((await box(words(english))).left - left < 40, `${kind} starts at the left`);
      assert.equal((await styles(block, 'direction')).direction, 'ltr', kind);
    }
  });

  check(
    'a finger on a piece puts the caret after it',
    { view: 'pieces', device: 'phone' },
    async (editor) => {
      await editor.field.getByText('@Ada Quill', { exact: true }).tap();
      await editor.focused();
      await eventually(() => editor.caret(), [2, 2, 0]);
      await editor.field.getByRole('img', { name: 'hallwave' }).tap();
      await eventually(() => editor.caret(), [2, 10, 0]);
    }
  );

  for (const theme of THEMES) {
    for (const device of NAMES) {
      check(`the suggestions: ${theme}, ${device}`, { theme, device }, async (editor) => {
        const { width, height } = DEVICES[device].viewport;
        const [surface, on, line, over, focusRing] = await colors(
          editor,
          'Surface.Container',
          'Surface.OnContainer',
          'Surface.ContainerLine',
          'Surface.ContainerHover',
          'Other.FocusRing'
        );
        await editor.field.click();
        await editor.type('@');
        await editor.offers('Mentions');
        const list = editor.menu.locator('header').locator('xpath=..');
        await assertStyles('the list', list, {
          backgroundColor: surface,
          color: on,
          borderTopWidth: '1px',
          borderTopColor: line,
          borderRadius: '8px',
          maxHeight: `${Math.round(height * 0.3 * 10) / 10}px`,
        });
        assert.notEqual((await styles(list, 'boxShadow')).boxShadow, 'none');
        // As wide as the box, 8 px over it, and at most 30 % of the window high.
        const frame = await box(shellOf(editor));
        const menu = await box(list);
        assert.deepEqual([menu.left, menu.right], [frame.left, frame.right]);
        assert.equal(frame.top - menu.bottom, 8);
        assert.equal(menu.width, width - 32);
        assert.ok(Math.abs(menu.height - height * 0.3) < 0.1, `${menu.height}`);

        const heading = editor.menu.getByText('Mentions', { exact: true });
        await assertStyles('its heading', heading, {
          fontSize: '12px',
          lineHeight: '16px',
          fontWeight: '600',
          color: on,
        });
        assert.equal((await box(heading)).left - menu.left, 13);
        const row = editor.menu.getByRole('button').first();
        await assertStyles('a row', row, {
          backgroundColor: surface,
          borderRadius: '4px',
          cursor: 'pointer',
        });
        const { left, top, width: wide, height: high } = await box(row);
        assert.deepEqual([left - menu.left, top - menu.top], [9, 49]);
        assert.deepEqual([wide, high], [menu.width - 18 - (await freeBeside(row)), 40]);
        const name = row.getByText('Robin Vale', { exact: true });
        await assertStyles('a name', name, {
          fontSize: '14px',
          lineHeight: '18px',
          fontWeight: '500',
          textOverflow: 'ellipsis',
        });
        assert.equal((await box(name)).left - left, 44, 'a picture of 24 px stands before it');
        await assertStyles('a user ID', row.getByText('@robin:example.org', { exact: true }), {
          fontSize: '12px',
          fontWeight: '400',
          opacity: '0.75',
        });
        const background = () =>
          row.evaluate((element) => getComputedStyle(element).backgroundColor);
        if (device === 'computer') {
          await row.hover();
          await eventually(background, over, 'under the pointer');
          await editor.page.mouse.move(5, 5);
          await eventually(background, surface);
        }
        await editor.press('ArrowDown');
        await eventually(background, over, 'with the focus');
        const ring = await styles(row, 'outlineStyle', 'outlineWidth', 'outlineColor');
        assert.deepEqual(ring, {
          outlineStyle: 'solid',
          outlineWidth: '3px',
          outlineColor: focusRing,
        });
        await editor.press('Escape');

        // A command has what it does under its name.
        await editor.fill([['p', '']]);
        await editor.type('/');
        await editor.offers('Commands');
        const command = editor.menu.getByRole('button').first();
        assert.equal((await box(command)).height, 64);
        // A long description ends in an ellipsis: all rows are as high.
        const heights = await editor.menu
          .getByRole('button')
          .evaluateAll((rows) => rows.map((one) => one.getBoundingClientRect().height));
        assert.deepEqual([...new Set(heights)], [64]);
        const commandName = await box(command.getByText('/me', { exact: true }));
        assert.equal(commandName.left - (await box(command)).left, 16);
        const says = command.getByText('Send action message', { exact: true });
        await assertStyles('what it does', says, {
          fontSize: '12px',
          lineHeight: '18px',
          opacity: '0.75',
        });
        assert.equal(
          (await box(says)).top - (await box(command.getByText('/me', { exact: true }))).bottom,
          4
        );
        // Few suggestions make a short list, still 8 px over the box.
        await editor.fill([['p', '']]);
        await editor.type(':');
        await editor.offers('Emojis');
        await editor.type('hallw');
        await eventually(async () => (await editor.rows()).length, 1, 'one emoji is offered');
        const short = await box(editor.menu.locator('header').locator('xpath=..'));
        assert.equal(short.height, 98);
        assert.equal(frame.top - short.bottom, 8);
        const picture = editor.menu.getByRole('img', { name: 'hallwave' });
        assert.deepEqual(await size(picture), [24, 24]);
      });
    }
  }

  for (const theme of THEMES) {
    for (const device of NAMES) {
      check(`the toolbar: ${theme}, ${device}`, { ...OPEN, theme, device }, async (editor) => {
        const [surface, on, line, over, active] = await colors(
          editor,
          'SurfaceVariant.Container',
          'SurfaceVariant.OnContainer',
          'SurfaceVariant.ContainerLine',
          'SurfaceVariant.ContainerHover',
          'SurfaceVariant.ContainerActive'
        );
        const frame = await box(shellOf(editor));
        // The line of text, a line of 1 px, and 44 px for the buttons.
        assert.equal(frame.height, 48 + 1 + 44);
        const place = async (name) => {
          const { left, top, width, height } = await box(editor.button(name));
          return [left - frame.left, top - frame.top, width, height];
        };
        assert.deepEqual(await place('Bold'), [5, 53, 36, 36]);
        assert.deepEqual(await place('Italic'), [45, 53, 36, 36]);
        assert.deepEqual(await place('Spoiler'), [205, 53, 36, 36]);
        // 12 px, a line, and 12 px between the formats and the blocks.
        assert.deepEqual(await place('Block Quote'), [266, 53, 36, 36]);
        assert.deepEqual(await place('Heading'), [426, 53, 56, 36]);
        const [, top, width, height] = await place('Markdown');
        assert.deepEqual([top, width, height], [57, 28, 28]);
        if (device !== 'phone') {
          assert.equal(frame.right - (await box(editor.button('Markdown'))).right, 9);
        }
        const bold = editor.button('Bold');
        assert.deepEqual(await size(bold.locator('svg')), [20, 20]);
        const rest = { backgroundColor: surface, color: on, borderRadius: '4px', opacity: '1' };
        await assertStyles('a button', bold, { ...rest, cursor: 'pointer' });
        const background = (name) =>
          editor.button(name).evaluate((element) => getComputedStyle(element).backgroundColor);
        assert.equal(await background('Markdown'), active, 'Markdown is on');
        await editor.field.click();
        await editor.press('Control+b');
        await eventually(() => background('Bold'), active, 'a format that is on');
        await editor.press('Control+b');
        await eventually(() => background('Bold'), surface);
        if (device === 'computer') {
          await bold.hover();
          await eventually(() => background('Bold'), over, 'under the pointer');
          const tip = editor.over.getByRole('tooltip');
          await tip.waitFor();
          const say = await box(tip);
          assert.equal((await box(bold)).top - say.bottom, 10, 'the tooltip stands over it');
          await editor.page.mouse.move(5, 5);
        }
        await editor.press('Control+;');
        await eventually(() => bold.isDisabled(), true);
        await assertStyles('a button that is off', bold, {
          opacity: await editor.call('disabledOpacity'),
          cursor: 'not-allowed',
        });
        const separator = await bold.evaluate((element) => {
          const { width, height } =
            element.parentElement.nextElementSibling.getBoundingClientRect();
          const style = getComputedStyle(element.parentElement.nextElementSibling);
          return [width, height, style.borderLeftColor];
        });
        assert.deepEqual(separator, [1, 12, line]);
      });
    }

    check(`the menu of the headings: ${theme}`, { ...OPEN, theme }, async (editor) => {
      const [surface, line] = await colors(editor, 'Surface.Container', 'Surface.ContainerLine');
      const button = editor.button('Heading');
      await button.click();
      const choice = editor.over.getByRole('button', { name: 'Heading 1', exact: true });
      await choice.waitFor();
      const menu = choice.locator('xpath=../..');
      await assertStyles('the menu', menu, {
        backgroundColor: surface,
        borderTopWidth: '1px',
        borderTopColor: line,
        borderRadius: '8px',
        paddingLeft: '4px',
      });
      assert.deepEqual(await size(menu), [126, 46]);
      assert.deepEqual(await size(choice), [36, 36]);
      const under = await box(button);
      const shown = await box(menu);
      assert.equal(under.top - shown.bottom, 5);
      assert.equal(shown.left + shown.width / 2, under.left + under.width / 2);
    });

    check(
      `the frame where nothing can be written: ${theme}`,
      { view: 'frame', theme },
      async (editor) => {
        const [surface, on, line] = await colors(
          editor,
          'SurfaceVariant.Container',
          'SurfaceVariant.OnContainer',
          'SurfaceVariant.ContainerLine'
        );
        const placeholder = editor.page.getByTestId('placeholder');
        await assertStyles('the frame', placeholder, {
          display: 'flex',
          alignItems: 'center',
          minHeight: '48px',
          height: '48px',
          backgroundColor: surface,
          color: on,
          boxShadow: `${line} 0px 0px 0px 1px inset`,
          borderRadius: '8px',
          marginTop: '16px',
        });
        assert.ok((await placeholder.getAttribute('class')).split(' ').includes('given'));
        assert.equal(await placeholder.innerText(), 'You cannot write here');
      }
    );
  }
});
