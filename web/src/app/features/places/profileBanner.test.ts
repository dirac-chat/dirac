import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  bannerOf,
  hasProfileFields,
  maySetBanner,
  namesToDelete,
  namesToWrite,
} from './profileBanner';

const NEW = 'm.banner_url';
const OLD = 'chat.commet.profile_banner';

test('the accepted name counts before the unstable one', () => {
  assert.equal(
    bannerOf({ [NEW]: 'mxc://a.example/1', [OLD]: 'mxc://a.example/2' }),
    'mxc://a.example/1'
  );
  assert.equal(bannerOf({ [OLD]: 'mxc://a.example/2' }), 'mxc://a.example/2');
});

test('only an mxc address is a banner', () => {
  assert.equal(bannerOf({ [NEW]: 'https://a.example/1.png' }), undefined);
  assert.equal(bannerOf({ [NEW]: '', [OLD]: 'mxc://a.example/2' }), 'mxc://a.example/2');
  assert.equal(bannerOf({ [NEW]: { url: 'mxc://a.example/1' } }), undefined);
  assert.equal(bannerOf({ displayname: 'A' }), undefined);
  assert.equal(bannerOf(null), undefined);
});

test('what is written is what is read afterwards', () => {
  const profiles = [
    {},
    { [OLD]: 'mxc://a.example/1' },
    { [NEW]: 'mxc://a.example/1' },
    { [NEW]: 'mxc://a.example/1', [OLD]: 'mxc://a.example/2' },
  ];
  profiles.forEach((profile) => {
    const next: Record<string, unknown> = { ...profile };
    namesToWrite(profile).forEach((name) => {
      next[name] = 'mxc://a.example/new';
    });
    assert.equal(bannerOf(next), 'mxc://a.example/new');
    namesToDelete(next).forEach((name) => delete next[name]);
    assert.equal(bannerOf(next), undefined);
  });
  assert.deepEqual(namesToWrite({}), [OLD]);
  assert.deepEqual(namesToDelete({ displayname: 'A' }), []);
});

test('a banner is offered only where the homeserver takes it', () => {
  const may = (fields?: object) =>
    maySetBanner((fields ? { 'm.profile_fields': fields } : {}) as never);
  assert.equal(may(), false);
  assert.equal(may({ enabled: true }), true);
  assert.equal(may({ enabled: false }), false);
  assert.equal(may({ enabled: true, disallowed: [OLD] }), false);
  assert.equal(may({ enabled: true, disallowed: ['org.other'] }), true);
  assert.equal(may({ enabled: true, allowed: ['org.other'] }), false);
  assert.equal(may({ enabled: true, allowed: [OLD], disallowed: [OLD] }), true);
});

test('a homeserver without profile fields is known by its answer', () => {
  assert.equal(hasProfileFields({} as never), true);
  assert.equal(hasProfileFields({ 'm.change_password': { enabled: true } } as never), false);
  assert.equal(hasProfileFields({ 'm.profile_fields': { enabled: false } } as never), true);
});
