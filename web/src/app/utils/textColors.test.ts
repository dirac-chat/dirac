import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { THEMES, namedColor, readableColor } from './textColors';

test('the colors of the themes are those of the app', () => {
  const source = readFileSync(
    new URL('../../../folds/src/theme/color.css.ts', import.meta.url),
    'utf8'
  );
  (['light', 'dark'] as const).forEach((theme) => {
    const own = source.slice(source.indexOf(`createGlobalTheme(\`.\${${theme}Theme}\``));
    const role = (name: string, key: string) =>
      own.slice(own.indexOf(`  ${name}: {`)).match(new RegExp(` ${key}: "(#\\w+)"`))?.[1];
    assert.equal(THEMES[theme].page, role('Surface', 'Container'));
    assert.equal(THEMES[theme].text, role('Surface', 'OnContainer'));
    assert.equal(THEMES[theme].spoiler, role('SurfaceVariant', 'ContainerActive'));
  });
});

test('the colors people use stay as they are in both themes', () => {
  [
    ...['#ff0000', '#00ff00', '#0000ff', '#ffd700', '#00ffff', '#ff00ff', '#ffa500', '#ffc0cb'],
    ...['#800000', '#008000', '#808080', '#c0c0c0', '#800080', '#008080', '#d3d3d3'],
  ].forEach((color) => {
    assert.equal(readableColor({ color }, 'light'), undefined, color);
    assert.equal(readableColor({ color }, 'dark'), undefined, color);
  });
  assert.equal(readableColor({ color: '#fff', background: '#000' }, 'light'), undefined);
  assert.equal(readableColor({ background: '#0000ff' }, 'light'), undefined);
  assert.equal(readableColor({}, 'dark'), undefined);
});

test('a color as light or as dark as what is behind it keeps its hue', () => {
  const parts = (color: string | undefined) => (color?.match(/\d+/g) ?? []).map(Number);
  const [red, green, blue] = parts(readableColor({ color: '#ffff00' }, 'light'));
  assert.ok(red === green && red > 100 && blue < 30, `yellow: ${red}, ${green}, ${blue}`);
  const navy = parts(readableColor({ color: '#000080' }, 'dark'));
  assert.ok(navy[0] === navy[1] && navy[2] > navy[0] + 40, `navy: ${navy}`);
  // Where it can be seen it stays: in the other theme, or on the sender's own color.
  assert.equal(readableColor({ color: '#ffff00' }, 'dark'), undefined);
  assert.equal(readableColor({ color: '#000080' }, 'light'), undefined);
  assert.equal(readableColor({ color: '#ffff00', background: '#222222' }, 'light'), undefined);
  assert.equal(readableColor({ color: '#000080', background: '#ffffff' }, 'dark'), undefined);
});

test('a color hardly other than what is behind it is moved until it can be read', () => {
  assert.match(readableColor({ color: '#ffffff' }, 'light') ?? '', /^rgb\((1[01]\d), \1, \1\)$/);
  assert.equal(readableColor({ color: '#ffffff' }, 'dark'), undefined);
  assert.equal(readableColor({ color: '#1e1e1e' }, 'light'), undefined);
  ['#1e1e1e', '#000', '#333333', '#000080'].forEach((color) =>
    assert.ok(readableColor({ color }, 'dark'), color)
  );
  ['#fff', '#fefefe', '#ffffe0', '#f1f1f1'].forEach((color) =>
    assert.ok(readableColor({ color }, 'light'), color)
  );
  // On a color of the sender's, in either theme.
  (['light', 'dark'] as const).forEach((theme) => {
    assert.ok(readableColor({ color: '#ff0000', background: '#fe0000' }, theme));
    assert.ok(readableColor({ background: THEMES[theme].text }, theme));
  });
  // In an open spoiler.
  assert.equal(readableColor({ color: '#d3d3d3' }, 'light'), undefined);
  assert.ok(readableColor({ color: '#d3d3d3', inSpoiler: true }, 'light'));
});

test('a color is taken as digits only', () => {
  assert.equal(namedColor('#fff'), '#fff');
  assert.equal(namedColor('ff0000'), '#ff0000');
  assert.equal(namedColor('url(a)'), undefined);
});
