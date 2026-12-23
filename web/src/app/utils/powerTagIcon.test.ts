import { test } from 'node:test';
import assert from 'node:assert/strict';

import { MemberPowerTagIcon } from '../../types/matrix/room';
import { powerTagIconSrc } from './powerTagIcon';

const mediaUrl = (mxc: string | undefined, size?: number) =>
  mxc === 'mxc://server/none' ? undefined : `https://home.test/${mxc?.slice(6)}?${size}`;
const src = (key: unknown) => powerTagIconSrc(mediaUrl, { key } as MemberPowerTagIcon);

test("a power tag's icon is an emoji or a picture of the homeserver", () => {
  assert.equal(src('🌻'), '🌻');
  assert.equal(src('👩‍🚀'), '👩‍🚀');
  assert.equal(src('mxc://server/id'), 'https://home.test/server/id?96');
  assert.equal(src('mxc://server/none'), '🌻');
});

test('anything else a room set as an icon shows none', () => {
  [
    'https://elsewhere.test/icon.png',
    '//elsewhere.test/icon.png',
    '/icon.png',
    'data:image/png;base64,AAAA',
    'blob:https://home.test/id',
    'MXC://server/id',
    'some text',
    '🌻'.repeat(100),
    '',
    undefined,
    null,
    7,
    {},
    ['🌻'],
  ].forEach((key) => assert.equal(src(key), undefined, String(key)));
  assert.equal(powerTagIconSrc(mediaUrl, undefined), undefined);
  assert.equal(powerTagIconSrc(mediaUrl, 'icon' as unknown as MemberPowerTagIcon), undefined);
});
