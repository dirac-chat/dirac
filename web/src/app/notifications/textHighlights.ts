import { ChildNode, Text } from 'domhandler';
import { walkNotificationText } from './matching';
import { eachGrapheme } from './graphemes';
import { KeywordMatchMode, NotificationSettings, SpecialNotificationKind } from './types';
import { resolveNotificationPolicy } from './policy';
import { normalForm } from '../utils/unicode';

export type HighlightTerm = { text: string; mode: KeywordMatchMode };
export type TextRange = { start: number; end: number };

/**
 * How many places of one message are marked, the first ones: every mark is an
 * element of its own.
 */
export const MAX_TEXT_RANGES = 500;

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
  // Lowercase the full string so contextual forms (e.g. Greek final sigma)
  // agree with detection; grapheme offsets also cover decomposed Hangul.
  const normalized = normalForm(text, 'NFC').replace(/\s+/gu, ' ').toLowerCase();
  const matches: TextRange[] = [];
  terms.forEach(({ text: term, mode }) => {
    const query = normalForm(term, 'NFC').replace(/\s+/gu, ' ').trim().toLowerCase();
    if (!query || !normalized.includes(query)) return;
    const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern =
      mode === 'substring'
        ? literal
        : `(?<![\\p{L}\\p{N}\\p{M}_])${literal}(?![\\p{L}\\p{N}\\p{M}_])`;
    Array.from(normalized.matchAll(new RegExp(pattern, 'gu'))).forEach((match) => {
      const at = match.index ?? 0;
      matches.push({ start: at, end: at + match[0].length });
    });
  });
  // Most texts hold none, and need not be taken apart.
  if (!matches.length) return [];

  // Where each character of the normalized text comes from.
  const starts: number[] = [];
  const ends: number[] = [];
  let spaces = false;
  eachGrapheme(text, (start, end) => {
    const plain = end === start + 1 && text.charCodeAt(start) < 128;
    const value = plain ? text[start] : normalForm(text.slice(start, end), 'NFC').toLowerCase();
    if (/^\s+$/u.test(value)) {
      if (spaces) ends[ends.length - 1] = end;
      else {
        starts.push(start);
        ends.push(end);
      }
      spaces = true;
      return;
    }
    spaces = false;
    for (let i = 0; i < value.length; i += 1) {
      starts.push(start);
      ends.push(end);
    }
  });
  const ranges = matches.map(({ start, end }) => ({ start: starts[start], end: ends[end - 1] }));
  const merged: TextRange[] = [];
  ranges
    .sort((a, b) => a.start - b.start)
    .forEach((range) => {
      const previous = merged[merged.length - 1];
      if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
      else merged.push({ ...range });
    });
  return merged.slice(0, MAX_TEXT_RANGES);
};

export const searchTextRanges = (text: string, regex: RegExp): TextRange[] => {
  const ranges = Array.from(
    text.matchAll(
      new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`)
    )
  )
    .filter((match) => match[0].length > 0)
    .slice(0, MAX_TEXT_RANGES)
    .map((match) => ({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length }));
  if (!ranges.length) return ranges;
  // The whole graphemes that the first and last characters found are in.
  const found = new Map<number, TextRange>();
  ranges.forEach(({ start, end }) => {
    const none = { start: 0, end: 0 };
    found.set(start, none).set(end - 1, none);
  });
  eachGrapheme(text, (start, end) => {
    for (let at = start; at < end; at += 1) if (found.has(at)) found.set(at, { start, end });
  });
  return ranges.map(({ start, end }) => ({
    start: found.get(start)?.start ?? start,
    end: found.get(end - 1)?.end ?? end,
  }));
};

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
    const visit = (current: ChildNode) => walkNotificationText(current, (value, textNode) => {
      if (textNode) nodes.push({ node: textNode, start: text.length, end: text.length + value.length });
      text += value;
    });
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
