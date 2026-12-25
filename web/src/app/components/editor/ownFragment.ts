/* eslint-disable no-param-reassign */
import type { Editor } from 'slate';
import { BlockType, MarkType } from './types';

type Fields = Record<string, unknown>;
type Check = (value: unknown) => boolean;
type Kind = { within: (string | undefined)[]; fields?: Record<string, Check> };

const isText = (value: unknown): value is string => typeof value === 'string';
const isTruth = (value: unknown): value is boolean => typeof value === 'boolean';
const isOneOf =
  <T>(...values: T[]) =>
  (value: unknown): boolean =>
    values.includes(value as T);
const missingOr =
  (holds: (value: unknown) => boolean) =>
  (value: unknown): boolean =>
    value === undefined || holds(value);

const PIECES = [BlockType.Mention, BlockType.Emoticon, BlockType.Command];
const WORDS = [undefined, ...PIECES];
const LINES = [
  BlockType.Paragraph,
  BlockType.Heading,
  BlockType.QuoteLine,
  BlockType.ListItem,
  BlockType.CodeLine,
];
const BLOCKS = [
  BlockType.BlockQuote,
  BlockType.CodeBlock,
  BlockType.OrderedList,
  BlockType.UnorderedList,
];
// Lines pasted into a list, a quote or code keep the kind they had.
const ANY_LINES = [...LINES, ...BLOCKS];

/** What each kind of node holds: which kinds stand in it (`undefined` is text), and its other fields. */
const KINDS = new Map(
  Object.entries<Kind>({
    [BlockType.Paragraph]: { within: WORDS },
    [BlockType.Heading]: { within: WORDS, fields: { level: isOneOf(1, 2, 3) } },
    [BlockType.QuoteLine]: { within: WORDS },
    [BlockType.ListItem]: { within: WORDS },
    [BlockType.CodeLine]: { within: WORDS },
    [BlockType.BlockQuote]: { within: ANY_LINES },
    [BlockType.CodeBlock]: { within: ANY_LINES },
    [BlockType.OrderedList]: { within: ANY_LINES },
    [BlockType.UnorderedList]: { within: ANY_LINES },
    [BlockType.Mention]: {
      within: [undefined],
      fields: {
        id: isText,
        name: isText,
        highlight: isTruth,
        eventId: missingOr(isText),
        viaServers: missingOr((value) => Array.isArray(value) && value.every(isText)),
      },
    },
    [BlockType.Emoticon]: { within: [undefined], fields: { key: isText, shortcode: isText } },
    [BlockType.Command]: { within: [undefined], fields: { command: isText } },
  })
);
const TEXT_FIELDS = new Map<string, Check>([
  ['text', isText],
  ['spoilerReason', missingOr(isText)],
  ...Object.values(MarkType).map((mark): [string, Check] => [mark, missingOr(isTruth)]),
]);

const isKnown = (node: unknown, kinds?: (string | undefined)[]): boolean => {
  if (!node || typeof node !== 'object') return false;
  const { type, children, ...others } = node as Fields;
  if (kinds && !kinds.includes(type as string | undefined)) return false;
  if (type === undefined && children === undefined) {
    return (
      isText(others.text) &&
      Object.entries(others).every(([name, value]) => TEXT_FIELDS.get(name)?.(value))
    );
  }
  const kind = isText(type) ? KINDS.get(type) : undefined;
  return (
    !!kind &&
    Object.entries(kind.fields ?? {}).every(([name, holds]) => holds(others[name])) &&
    Array.isArray(children) &&
    children.length > 0 &&
    children.every((child) => isKnown(child, kind.within))
  );
};

/** Whether these nodes are ones the message box makes, each with all it needs to be shown and sent. */
export const isOwnFragment = (nodes: unknown): boolean =>
  Array.isArray(nodes) && nodes.every((node) => isKnown(node));

/**
 * Pastes what was copied from a message box with its formats and pieces, and
 * what any other editor of this kind left on the clipboard as plain text: its
 * nodes are not ours, and one that lacks something cannot even be drawn.
 */
export const withOwnFragments = (editor: Editor): Editor => {
  const { insertFragmentData } = editor;
  editor.insertFragmentData = (data) => {
    const { insertFragment } = editor;
    let own = true;
    let isRead = false;
    editor.insertFragment = (fragment, options) => {
      isRead = true;
      own = isOwnFragment(fragment);
      if (own) insertFragment(fragment, options);
    };
    try {
      return insertFragmentData(data) && own;
    } catch (error) {
      // What cannot even be read is not ours either.
      if (isRead) throw error;
      return false;
    } finally {
      editor.insertFragment = insertFragment;
    }
  };
  return editor;
};
