import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lacksCard } from './card';

const CHROMIUM =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/160.0.0.0 Safari/537.36';
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:150.0) Gecko/20100101 Firefox/150.0';
const WEBKIT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 Version/26.0 Safari/605.1.15';

test('graphics by the processor are known by their name', () => {
  [
    'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)',
    'ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)',
    'llvmpipe, or similar',
    'softpipe',
  ].forEach((name) => assert.ok(lacksCard(CHROMIUM, { name, samples: 8 }), name));
  assert.ok(!lacksCard(CHROMIUM, { name: 'ANGLE (Intel, Mesa Intel(R) UHD 620)', samples: 4 }));
  assert.ok(!lacksCard(FIREFOX, { name: 'Radeon R9 200 Series, or similar', samples: 4 }));
});

test('where the name is hidden, by how little they smooth', () => {
  assert.ok(lacksCard(WEBKIT, { name: 'Apple GPU', samples: 4 }));
  assert.ok(!lacksCard(WEBKIT, { name: 'Apple GPU', samples: 8 }));
});

test('a browser that says nothing has none, but Firefox may only not tell', () => {
  assert.ok(lacksCard(CHROMIUM, undefined));
  assert.ok(lacksCard(WEBKIT, undefined));
  assert.ok(!lacksCard(FIREFOX, undefined));
});
