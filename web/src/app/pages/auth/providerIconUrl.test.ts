import { test } from 'node:test';
import assert from 'node:assert/strict';
import { providerIconUrl } from './providerIconUrl';

const at = (mxc: string) => providerIconUrl('https://matrix.example.org', mxc);

test('a provider’s picture is a thumbnail of the homeserver’s', () => {
  const thumbnail =
    'https://matrix.example.org/_matrix/media/v3/thumbnail/media.example/abc?width=96&height=96&method=crop';
  assert.equal(at('mxc://media.example/abc'), thumbnail);
  assert.equal(
    providerIconUrl('https://matrix.example.org/', 'mxc://media.example/abc'),
    thumbnail
  );
});

test('what is not exactly a server and an ID is no picture', () => {
  for (const mxc of [
    '',
    'https://media.example/abc',
    'mxc://media.example',
    'mxc://media.example/',
    'mxc:///abc',
    'mxc://media.example/abc/more',
    'mxc://media.example/abc?width=1',
    'mxc://media.example/abc#part',
    ' mxc://media.example/abc',
  ]) {
    assert.equal(at(mxc), undefined, mxc);
  }
});

test('the server and the ID cannot lead anywhere else', () => {
  assert.equal(
    at('mxc://media.example:8448/a%2F..%2Fb'),
    'https://matrix.example.org/_matrix/media/v3/thumbnail/media.example%3A8448/a%252F..%252Fb?width=96&height=96&method=crop'
  );
});
