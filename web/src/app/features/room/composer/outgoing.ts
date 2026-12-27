import type { Descendant } from 'slate';
import { createCommandElement, getBeginCommand } from '../../../components/editor/utils';
import { BlockType } from '../../../components/editor/types';
import {
  collectMentions,
  customHtmlEqualsPlainText,
  toMatrixCustomHTML,
  toPlainText,
  trimCommand,
  trimCustomHtml,
} from '../../../components/editor/output';
import { Command } from '../../../hooks/commands/descriptions';
import type { MsgContent } from '../../../state/outbox/sends';
import type { IReplyDraft, TUploadCaption } from '../../../state/room/roomInputDrafts';
import { getMentionContent } from '../../../utils/room';
import { sanitizeText } from '../../../utils/sanitize';

/** What stands in the message box, as it can be sent. */
export type Written = {
  plain: string;
  html: string;
  /** The command it begins with, without its slash; what follows is in `plain` and `html`. */
  command?: string;
  mentions: { users: Set<string>; room: boolean };
};

type EditorContent = Parameters<typeof getBeginCommand>[0];

export const readWritten = (editor: EditorContent, account: string, markdown: boolean): Written => {
  const { children } = editor;
  const command = getBeginCommand(editor);
  const plain = toPlainText(children, markdown).trim();
  const html = trimCustomHtml(
    toMatrixCustomHTML(children, {
      allowTextFormatting: true,
      allowBlockMarkdown: markdown,
      allowInlineMarkdown: markdown,
    })
  );
  const mentions = collectMentions(account, editor);
  if (command === undefined) return { plain, html, mentions };
  return {
    plain: trimCommand(command, plain).trim(),
    html: trimCommand(command, html).trim(),
    command,
    mentions,
  };
};

type OwnCommand = { msgtype: string; face?: string };
/** The commands that make a message of what follows them. */
const OWN_COMMANDS = new Map<string, OwnCommand>([
  [Command.Me, { msgtype: 'm.emote' }],
  [Command.Notice, { msgtype: 'm.notice' }],
  [Command.Shrug, { msgtype: 'm.text', face: '¯\\_(ツ)_/¯' }],
  [Command.TableFlip, { msgtype: 'm.text', face: '(╯°□°)╯︵ ┻━┻' }],
  [Command.UnFlip, { msgtype: 'm.text', face: '┬─┬ノ( º_ºノ)' }],
]);

/** Whether a command makes a message, instead of doing something. */
export const makesMessage = (command: string): boolean => OWN_COMMANDS.has(command);

/** The words of a message, with what its command adds to them; undefined when there are none. */
const wordsOf = ({ plain, html, command }: Written) => {
  const { msgtype, face } = OWN_COMMANDS.get(command ?? '') ?? {
    msgtype: 'm.text',
    face: undefined,
  };
  if (!face) return plain ? { msgtype, plain, html } : undefined;
  return {
    msgtype,
    plain: `${face} ${plain}`.trim(),
    html: `${sanitizeText(face)} ${html}`.trim(),
  };
};

const mentionsOf = (
  { mentions: { users, room } }: Written,
  reply: IReplyDraft | undefined,
  account: string
) => {
  const all = new Set(users);
  if (reply?.userId) all.add(reply.userId);
  all.delete(account);
  return getMentionContent(Array.from(all), room);
};

/** The message that the words make by themselves; undefined when there is nothing to say. */
export const messageOf = (
  written: Written,
  reply: IReplyDraft | undefined,
  account: string
): MsgContent | undefined => {
  const words = wordsOf(written);
  if (!words) return undefined;
  const { msgtype, plain, html } = words;
  const content: MsgContent = {
    msgtype,
    body: plain,
    'm.mentions': mentionsOf(written, reply, account),
  };
  // What a reply says stays apart from the words it answers.
  if (reply || !customHtmlEqualsPlainText(html, plain)) {
    content.format = 'org.matrix.custom.html';
    content.formatted_body = html;
  }
  return content;
};

/** The words as they go with files; undefined when there are none. */
export const captionOf = (
  written: Written,
  reply: IReplyDraft | undefined,
  account: string
): TUploadCaption | undefined => {
  const { plain, html } = written;
  if (!plain) return undefined;
  return {
    body: plain,
    formattedBody: customHtmlEqualsPlainText(html, plain) ? undefined : html,
    mentions: mentionsOf(written, reply, account),
  };
};

/** A command and what follows it, as it was typed. */
export const typedCommand = (command: string, words: string): string =>
  `/${command} ${words}`.trim();

/** The same as the message box holds it. */
export const commandFragment = (command: string, words: string): Descendant[] => [
  {
    type: BlockType.Paragraph,
    children: [{ text: '' }, createCommandElement(command), { text: ` ${words}` }],
  },
];

/** The thread an answer is for; undefined for the room's main timeline. */
export const threadOfReply = (reply: IReplyDraft | undefined): string | undefined => {
  if (reply?.threadRoot) return reply.threadRoot;
  const relation = reply?.relation;
  return relation?.rel_type === 'm.thread' ? relation.event_id : undefined;
};
