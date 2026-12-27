import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Descendant } from 'slate';
import { editorWith, line } from '../../../../../tests/support/slateEditor';
import { createCommandElement, createMentionElement } from '../../../components/editor/utils';
import {
  captionOf,
  commandFragment,
  makesMessage,
  messageOf,
  readWritten,
  threadOfReply,
  typedCommand,
} from './outgoing';

const ME = '@me:example.org';
const ADA = '@ada:example.org';
const reply = { userId: ADA, eventId: '$one', body: 'Question' };
const read = (content: Descendant[], markdown = true) =>
  readWritten(editorWith(...content), ME, markdown);
const say = (...content: Parameters<typeof line>) => read([line(...content)]);
const typed = (command: string, words = '') => say('', createCommandElement(command), ` ${words}`);

test('plain words go as they are, formatted ones with their format', () => {
  assert.deepEqual(messageOf(say('  Hello '), undefined, ME), {
    msgtype: 'm.text',
    body: 'Hello',
    'm.mentions': {},
  });
  const bold = messageOf(say('Hello **there**'), undefined, ME);
  assert.equal(bold?.format, 'org.matrix.custom.html');
  assert.match(String(bold?.formatted_body), /<strong[^>]*>there<\/strong>/);
  // Without markdown the signs are words.
  const signs = messageOf(read([line('**there**')], false), undefined, ME);
  assert.deepEqual([signs?.body, signs?.format], ['**there**', undefined]);
  assert.equal(messageOf(say('   '), undefined, ME), undefined);
});

test('a reply is formatted, and mentions whom it answers but never oneself', () => {
  assert.deepEqual(messageOf(say('Fine'), reply, ME), {
    msgtype: 'm.text',
    body: 'Fine',
    'm.mentions': { user_ids: [ADA] },
    format: 'org.matrix.custom.html',
    formatted_body: 'Fine',
  });
  assert.deepEqual(messageOf(say('Fine'), reply, ADA)?.['m.mentions'], {});
  const both = messageOf(
    say(
      'Hi ',
      createMentionElement(ADA, 'Ada', false),
      ' and ',
      createMentionElement(ME, 'Me', true),
      ''
    ),
    reply,
    ME
  );
  assert.deepEqual(both?.['m.mentions'], { user_ids: [ADA] });
});

test('the commands that make a message', () => {
  const me = messageOf(typed('me', 'waves'), undefined, ME);
  assert.deepEqual([me?.msgtype, me?.body], ['m.emote', 'waves']);
  const notice = messageOf(typed('notice', 'Mind the gap'), undefined, ME);
  assert.deepEqual([notice?.msgtype, notice?.body], ['m.notice', 'Mind the gap']);
  assert.equal(messageOf(typed('me'), undefined, ME), undefined);
  assert.equal(messageOf(typed('notice'), undefined, ME), undefined);

  assert.equal(messageOf(typed('shrug'), undefined, ME)?.body, '¯\\_(ツ)_/¯');
  assert.equal(
    messageOf(typed('shrug', 'Who knows'), undefined, ME)?.body,
    '¯\\_(ツ)_/¯ Who knows'
  );
  assert.equal(messageOf(typed('tableflip', 'no'), undefined, ME)?.body, '(╯°□°)╯︵ ┻━┻ no');
  assert.equal(messageOf(typed('unflip'), undefined, ME)?.body, '┬─┬ノ( º_ºノ)');
  assert.equal(makesMessage('shrug'), true);
  assert.equal(makesMessage('join'), false);
  assert.equal(makesMessage('toString'), false);
});

test('words that go with files say no more than they have to', () => {
  assert.deepEqual(captionOf(say('The roof'), undefined, ME), {
    body: 'The roof',
    formattedBody: undefined,
    mentions: {},
  });
  assert.match(captionOf(say('*The* roof'), reply, ME)?.formattedBody ?? '', /<(i|em)[^>]*>The</);
  assert.equal(captionOf(say(''), reply, ME), undefined);
});

test('a command that failed can be told, and put back into the box', () => {
  assert.equal(typedCommand('invite', '@a:b'), '/invite @a:b');
  assert.equal(typedCommand('leave', ''), '/leave');
  const again = read(commandFragment('invite', '@a:b @c:d'));
  assert.deepEqual([again.command, again.plain], ['invite', '@a:b @c:d']);
});

test('the thread of a reply, also of one that an older version wrote down', () => {
  assert.equal(threadOfReply(undefined), undefined);
  assert.equal(threadOfReply(reply), undefined);
  assert.equal(threadOfReply({ ...reply, threadRoot: '$root' }), '$root');
  const relation = { rel_type: 'm.thread', event_id: '$old' };
  assert.equal(threadOfReply({ ...reply, relation } as typeof reply), '$old');
});
