import { ChildNode, Text, isTag, isText, hasChildren } from 'domhandler';
import { blockTags } from './matching';
import { KeywordMatchMode, NotificationSettings, SpecialNotificationKind } from './types';
import { resolveNotificationPolicy } from './policy';

export type HighlightTerm = { text: string; mode: KeywordMatchMode };
export type TextRange = { start: number; end: number };

export const notificationHighlightTerms = (
  settings: NotificationSettings,
  roomId: string,
  displayName?: string,
  username?: string
): HighlightTerm[] => {
  const policy = resolveNotificationPolicy(settings, roomId, 'room');
  const enabled = (kind: SpecialNotificationKind) =>
    (policy.specialMessages ?? settings.specials[kind]) !== 'disable';
  const terms: HighlightTerm[] = [];
  if (displayName && enabled('display_name')) terms.push({ text: displayName, mode: 'whole_word' });
  if (username && enabled('username')) terms.push({ text: username, mode: 'whole_word' });
  if (!policy.suppressAtRoom && enabled('at_room'))
    terms.push({ text: '@room', mode: 'whole_word' });
  if (enabled('keyword'))
    settings.keywords.forEach((text) =>
      terms.push({ text, mode: settings.keywordMatchMode ?? 'whole_word' })
    );
  return terms;
};

/** Normalize for matching while retaining original offsets for rendering. */
export const textHighlightRanges = (text: string, terms: HighlightTerm[]): TextRange[] => {
  if (!terms.length || !text) return [];
  let normalized = '';
  const offsets: TextRange[] = [];
  // Hangul L/V/T components compose under NFC but are letters, not marks.
  const clusters =
    /(?:[\u1100-\u1112][\u1161-\u1175]|[\uac00-\ud7a3])[\u11a8-\u11c2]?\p{M}*|\P{M}\p{M}*|\p{M}+/gu;
  Array.from(text.matchAll(clusters)).forEach((part) => {
    const start = part.index ?? 0;
    const end = start + part[0].length;
    const value = part[0].normalize('NFC').toLowerCase();
    if (/^\s+$/u.test(value)) {
      if (normalized.endsWith(' ')) {
        offsets[offsets.length - 1].end = end;
        return;
      }
      normalized += ' ';
      offsets.push({ start, end });
      return;
    }
    normalized += value;
    for (let i = 0; i < value.length; i += 1) offsets.push({ start, end });
  });
  // Lowercase the full string so contextual forms (e.g. Greek final sigma)
  // agree with detection; grapheme offsets also cover decomposed Hangul.
  normalized = text.normalize('NFC').replace(/\s+/gu, ' ').toLowerCase();
  const ranges: TextRange[] = [];
  terms.forEach(({ text: term, mode }) => {
    const query = term.normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase();
    if (!query) return;
    const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern =
      mode === 'substring'
        ? literal
        : `(?<![\\p{L}\\p{N}\\p{M}_])${literal}(?![\\p{L}\\p{N}\\p{M}_])`;
    Array.from(normalized.matchAll(new RegExp(pattern, 'gu'))).forEach((match) => {
      const at = match.index ?? 0;
      ranges.push({ start: offsets[at].start, end: offsets[at + match[0].length - 1].end });
    });
  });
  const merged: TextRange[] = [];
  ranges
    .sort((a, b) => a.start - b.start)
    .forEach((range) => {
      const previous = merged[merged.length - 1];
      if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
      else merged.push({ ...range });
    });
  return merged;
};

export const searchTextRanges = (text: string, regex: RegExp): TextRange[] =>
  Array.from(
    text.matchAll(
      new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`)
    )
  )
    .filter((match) => match[0].length > 0)
    .map((match) => ({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length }));

const htmlRangeCache = new WeakMap<object, WeakMap<ChildNode, Map<Text, TextRange[]>>>();
const htmlRanges = (node: Text, key: object, match: (text: string) => TextRange[]): TextRange[] => {
  let root: ChildNode = node;
  while (root.parent) root = root.parent as ChildNode;
  while (root.prev) root = root.prev;
  let roots = htmlRangeCache.get(key);
  if (!roots) {
    roots = new WeakMap();
    htmlRangeCache.set(key, roots);
  }
  let result = roots.get(root);
  if (!result) {
    let text = '';
    const nodes: { node: Text; start: number; end: number }[] = [];
    const visit = (current: ChildNode) => {
      if (isText(current)) {
        nodes.push({ node: current, start: text.length, end: text.length + current.data.length });
        text += current.data;
      } else if (hasChildren(current)) {
        if (isTag(current) && ['mx-reply', 'script', 'style'].includes(current.name)) return;
        const block = isTag(current) && blockTags.has(current.name);
        if (block) text += '\n';
        if (isTag(current) && current.name === 'br') text += '\n';
        current.children.forEach(visit);
        if (block) text += '\n';
      }
    };
    let sibling: ChildNode | null = root;
    while (sibling) {
      visit(sibling);
      sibling = sibling.next;
    }
    const ranges = match(text);
    result = new Map(
      nodes.map((item) => [
        item.node,
        ranges
          .filter((range) => range.end > item.start && range.start < item.end)
          .map((range) => ({
            start: Math.max(0, range.start - item.start),
            end: Math.min(item.end, range.end) - item.start,
          })),
      ])
    );
    roots.set(root, result);
  }
  return result.get(node) ?? [];
};

export const htmlTextHighlightRanges = (node: Text, terms: HighlightTerm[]): TextRange[] =>
  terms.length ? htmlRanges(node, terms, (text) => textHighlightRanges(text, terms)) : [];

export const htmlSearchTextRanges = (node: Text, regex: RegExp): TextRange[] =>
  htmlRanges(node, regex, (text) => searchTextRanges(text, regex));
