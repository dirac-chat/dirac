import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { parseCardAsync } from '@character-foundry/character-foundry/loader';
import { cardArchiveLimit, cardParts } from './cardParts';

const MIB = 1024 * 1024;

const chunk = (type: string, data: Buffer): Buffer => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, data, Buffer.alloc(4)]);
};
const png = (...chunks: Buffer[]) =>
  new Uint8Array(
    Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      chunk('IHDR', Buffer.alloc(13)),
      ...chunks,
      chunk('IDAT', Buffer.alloc(100)),
      chunk('IEND', Buffer.alloc(0)),
    ])
  );
const plain = (name: string, text: string) => chunk('tEXt', Buffer.from(`${name}\0${text}`));
/** Packed as the reader of cards takes it. */
const packed = (name: string, text: string) =>
  chunk('zTXt', Buffer.concat([Buffer.from(`${name}\0\0`), deflateRawSync(text)]));

const card = (name: string) =>
  JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', data: { name, description: 'd' } });
const inBase64 = (text: string) => Buffer.from(text).toString('base64');
const nameOf = async (bytes: Uint8Array) =>
  (await parseCardAsync(cardParts(bytes), { extractAssets: false })).card.data.name;

test('a card is read from every kind of text of a picture', async () => {
  assert.equal(await nameOf(png(plain('chara', inBase64(card('Ada'))))), 'Ada');
  assert.equal(await nameOf(png(packed('chara', card('Bram')))), 'Bram');
  assert.equal(await nameOf(png(plain('Chara', card('Cleo')))), 'Cleo');
  const beside = png(
    plain('Software', 'a pen'),
    packed('workflow', '{}'),
    plain('ccv3', card('Dov'))
  );
  assert.equal(await nameOf(beside), 'Dov');
});

test('only what may be a card is handed on, once or twice', () => {
  const long = packed('comment', 'a'.repeat(4 * MIB));
  const cards = packed('chara', card('Ada'));
  const parts = cardParts(png(...Array(50).fill(long), ...Array(50).fill(cards)));
  assert.equal(parts.length, 8 + 2 * cards.length);
  const texts = plain('chara', card('Ada'));
  assert.ok(cardParts(png(...Array(1000).fill(texts))).length <= 8 + 16 * texts.length);
});

test('another file stays as it is, and one cut off ends', () => {
  const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 1, 2, 3);
  assert.equal(cardParts(jpeg), jpeg);
  const whole = png(plain('chara', card('Ada')));
  for (let length = 8; length < whole.length; length += 7) {
    assert.ok(cardParts(whole.subarray(0, length)).length <= length);
  }
  assert.equal(cardArchiveLimit(jpeg), 32 * MIB);
});
