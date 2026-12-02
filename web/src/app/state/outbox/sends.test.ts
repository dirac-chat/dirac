import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MsgContent, buildOutboxSendContents, buildStickerSend } from './sends';

const MsgType = { Image: 'm.image', Text: 'm.text' } as const;

const image = (name: string): MsgContent => ({
  msgtype: MsgType.Image,
  body: name,
  filename: name,
  url: `mxc://example.org/${name}`,
});

const ME = '@me:example.org';
const reply = { eventId: '$reply', userId: '@them:example.org', body: 'their message' };
const selfReply = { eventId: '$mine', userId: ME, body: 'my message' };
const caption = {
  body: 'look at these',
  formattedBody: '<b>look</b> at these',
  mentions: { user_ids: ['@bot:example.org'] },
};

test('one file with text: the text is a caption on that file', () => {
  const out = buildOutboxSendContents({ caption, replyTo: reply }, [image('a.png')], ME);
  assert.equal(out.length, 1);
  const [a] = out;
  assert.equal(a.msgtype, MsgType.Image);
  assert.equal(a.filename, 'a.png');
  assert.equal(a.body, caption.body);
  assert.equal(a.format, 'org.matrix.custom.html');
  assert.equal(a.formatted_body, caption.formattedBody);
  assert.deepEqual(a['m.mentions'], caption.mentions);
  assert.deepEqual(a['m.relates_to'], { 'm.in_reply_to': { event_id: reply.eventId } });
});

test('two or more files with text: files go bare, then one trailing m.text', () => {
  const inputs = [image('a.png'), image('b.png'), image('c.png')];
  const out = buildOutboxSendContents({ caption, replyTo: reply }, inputs, ME);
  assert.equal(out.length, 4);
  out.slice(0, 3).forEach((content, i) => {
    assert.equal(content.msgtype, MsgType.Image);
    assert.equal(content.body, inputs[i].filename);
    assert.equal(content['m.relates_to'], undefined);
    assert.deepEqual(content['m.mentions'], {});
    assert.equal(content.format, undefined);
  });
  const text = out[3];
  assert.equal(text.msgtype, MsgType.Text);
  assert.equal(text.body, caption.body);
  assert.equal(text.format, 'org.matrix.custom.html');
  assert.equal(text.formatted_body, caption.formattedBody);
  assert.deepEqual(text['m.mentions'], caption.mentions);
  assert.deepEqual(text['m.relates_to'], { 'm.in_reply_to': { event_id: reply.eventId } });
});

test('plain-text caption sets no format on the trailing text', () => {
  const out = buildOutboxSendContents(
    { caption: { body: 'hi' } },
    [image('a.png'), image('b.png')],
    ME
  );
  assert.equal(out[2].format, undefined);
  assert.equal(out[2].formatted_body, undefined);
  assert.deepEqual(out[2]['m.mentions'], {});
});

test('no text: the reply rides the first file and mentions the replied-to user', () => {
  const out = buildOutboxSendContents({ replyTo: reply }, [image('a.png'), image('b.png')], ME);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0]['m.relates_to'], { 'm.in_reply_to': { event_id: reply.eventId } });
  assert.deepEqual(out[0]['m.mentions'], { user_ids: [reply.userId] });
  assert.equal(out[1]['m.relates_to'], undefined);
  assert.deepEqual(out[1]['m.mentions'], {});
});

test('no text, replying to yourself: no self-mention', () => {
  const out = buildOutboxSendContents({ replyTo: selfReply }, [image('a.png')], ME);
  assert.deepEqual(out[0]['m.relates_to'], { 'm.in_reply_to': { event_id: selfReply.eventId } });
  assert.deepEqual(out[0]['m.mentions'], {});
});

test('no text, no reply: bare files gain only an empty mentions block', () => {
  const inputs = [image('a.png'), image('b.png')];
  const out = buildOutboxSendContents({}, inputs, ME);
  assert.deepEqual(
    out,
    inputs.map((content) => ({ ...content, 'm.mentions': {} }))
  );
  assert.notEqual(out[0], inputs[0]);
});

const sticker = { body: 'wave', url: 'mxc://example.org/wave', info: { w: 256, h: 256 } };

test('sticker without a reply: bare sticker with an empty m.mentions', () => {
  const content = buildStickerSend(sticker, undefined, ME);
  assert.deepEqual(content, { ...sticker, 'm.mentions': {} });
});

test('sticker reply: mentions its sender, and leaves the relation to the backend', () => {
  const content = buildStickerSend(sticker, reply, ME);
  // Inside a thread the backend writes the thread's relation only where the
  // content has none of its own.
  assert.equal(content['m.relates_to'], undefined);
  assert.deepEqual(content['m.mentions'], { user_ids: ['@them:example.org'] });
});

test('sticker reply to self: no self-mention', () => {
  const content = buildStickerSend(sticker, selfReply, ME);
  assert.equal(content['m.relates_to'], undefined);
  assert.deepEqual(content['m.mentions'], {});
});
