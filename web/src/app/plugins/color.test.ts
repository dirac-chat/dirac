import assert from 'node:assert/strict';
import test from 'node:test';
import { ThemeKind } from '../hooks/themePreference';
import { accessibleColor } from './color';

// Exact expected hex values verified against chroma-js v3.3.0.
const CASES: Array<[string, string, string]> = [
  ['#000', '#919191', '#000000'],
  ['#fff', '#ffffff', '#777777'],
  ['#ff0000', '#ff3017', '#f40000'],
  ['#00ff00', '#00ff00', '#009200'],
  ['#0000ff', '#955dff', '#0000ff'],
  ['#123456', '#7892bb', '#123456'],
  ['#abcdef', '#abcdef', '#587a99'],
  ['#368bd6', '#4495e1', '#177bc5'],
  ['#ac3ba8', '#d764d1', '#ac3ba8'],
  ['#03b381', '#03b381', '#008b5c'],
  ['#e64f7a', '#f35b84', '#d43d6b'],
  ['#ff812d', '#ff812d', '#c75300'],
  ['#2dc2c5', '#2dc2c5', '#00878b'],
  ['#5c56f5', '#8978ff', '#5c56f5'],
  ['#74d12c', '#74d12c', '#208a00'],
  ['rgb(10, 20, 30)', '#88929f', '#0a141e'],
  ['rgba(10, 20, 30, 0.5)', '#88929f80', '#0a141e80'],
  ['hsl(200, 80%, 30%)', '#5897c3', '#0f618a'],
  ['#12345678', '#7892bb78', '#12345678'],
];

test('accessibleColor matches chroma-js CIELAB lightness clamping', () => {
  for (const [input, expectedDark, expectedLight] of CASES) {
    assert.equal(accessibleColor(ThemeKind.Dark, input), expectedDark, `dark: ${input}`);
    assert.equal(accessibleColor(ThemeKind.Light, input), expectedLight, `light: ${input}`);
  }
});

test('accessibleColor returns invalid inputs unchanged', () => {
  for (const invalid of ['', 'notacolor', '#12345', '#gggggg', 'rgb(1, 2)']) {
    assert.equal(accessibleColor(ThemeKind.Dark, invalid), invalid);
    assert.equal(accessibleColor(ThemeKind.Light, invalid), invalid);
  }
});
