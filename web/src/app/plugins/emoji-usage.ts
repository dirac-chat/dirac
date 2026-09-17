import parse from 'html-dom-parser';
import { ChildNode, isTag, isText } from 'domhandler';
import { IEmoji, emojis } from './emoji';

export type EmojiContext = 'reaction' | 'message';
export type EmojiUsageKind = EmojiContext | 'join';
export type UsageEmoji = { key: string; shortcode?: string };
export type EmojiUsageOperation = {
  id: string;
  target: string;
  at: number;
  kind: EmojiUsageKind | 'edit' | 'remove';
  emojis: UsageEmoji[];
  // When editing a message predating this tracker, only newly added emojis count.
  baseline?: UsageEmoji[];
};
export type EmojiScore = UsageEmoji & { reaction: number; message: number; lastUsed: number };

export const EMOJI_HALF_LIFE = 14 * 24 * 60 * 60 * 1000;
export const EMOJI_USAGE_PREFIX = 'chat.dirac.emoji_usage.v1.';
// A year is >26 half-lives. Bound the private undo journal as well as its age.
// The synchronized floor prevents an offline writer resurrecting evicted uses.
export const EMOJI_HISTORY_MAX_AGE = 365 * 24 * 60 * 60 * 1000;
export const EMOJI_HISTORY_MAX_BYTES = 1500000;
export type UsageFloor = { at: number; id: string };
export const compareUsagePosition = (a: UsageFloor, b: UsageFloor): number =>
  a.at - b.at || a.id.localeCompare(b.id);
export const readUsageFloor = (content: unknown): UsageFloor => {
  const floor = (content as { floor?: UsageFloor } | null)?.floor;
  return floor && Number.isFinite(floor.at) && typeof floor.id === 'string'
    ? floor
    : { at: 0, id: '' };
};

export function compactEmojiUsage(
  operations: EmojiUsageOperation[],
  floor: UsageFloor,
  now: number
): { operations: EmojiUsageOperation[]; floor: UsageFloor } {
  const ageFloor = { at: now - EMOJI_HISTORY_MAX_AGE, id: '' };
  let nextFloor = compareUsagePosition(floor, ageFloor) > 0 ? floor : ageFloor;
  const unique = new Map(operations.map((op) => [op.id, op]));
  const sorted = [...unique.values()]
    .filter((op) => compareUsagePosition(op, nextFloor) > 0)
    .sort((a, b) => compareUsagePosition(b, a));
  let size = 0;
  const retained: EmojiUsageOperation[] = [];
  sorted.some((op) => {
    size += JSON.stringify(op).length * 2;
    if (size > EMOJI_HISTORY_MAX_BYTES) {
      nextFloor = { at: op.at, id: op.id };
      return true;
    }
    retained.push(op);
    return false;
  });
  return { operations: retained, floor: nextFloor };
}
export const EMOJI_WEIGHTS = {
  reaction: { reaction: 1, message: 0.25 },
  join: { reaction: 0.5, message: 0.125 },
  message: { reaction: 0.25, message: 1 },
} as const;

// Presentation selectors are equivalent; tone, gender and ZWJ sequences aren't.
export const normalizeEmojiKey = (key: string): string =>
  key.startsWith('mxc://') ? key : key.replace(/\uFE0F/g, '');

export const nativeEmojiByKey = new Map<string, IEmoji>();
emojis.forEach((emoji) => {
  nativeEmojiByKey.set(normalizeEmojiKey(emoji.unicode), emoji);
  emoji.skins?.forEach((skin) => {
    nativeEmojiByKey.set(normalizeEmojiKey(skin.unicode), {
      ...skin,
      shortcode: emoji.shortcode,
    });
  });
});

export const usageEmoji = (key: string, shortcode?: string): UsageEmoji | undefined => {
  const normalized = normalizeEmojiKey(key);
  if (nativeEmojiByKey.has(normalized)) return { key: normalized };
  if (/^mxc:\/\/[^/\s]+\/[^\s]+$/.test(key)) {
    return { key, shortcode: shortcode || 'emoji' };
  }
  return undefined;
};

// Match complete sequences before looking them up, so an unknown joined emoji
// cannot accidentally teach its individual constituent emojis.
const unicodePattern = new RegExp(
  '(?:[0-9#*]\\uFE0F?\\u20E3|[\\u{1F1E6}-\\u{1F1FF}]{1,2}|' +
    '\\p{Extended_Pictographic}(?:\\uFE0F|\\p{Emoji_Modifier})*' +
    '(?:\\u200D\\p{Extended_Pictographic}(?:\\uFE0F|\\p{Emoji_Modifier})*)*' +
    '(?:[\\u{E0020}-\\u{E007E}]+\\u{E007F})?)',
  'gu'
);

/** Extract once from the authored body, not both HTML and its plain fallback. */
export function extractMessageEmojis(content: Record<string, unknown>): UsageEmoji[] {
  const found = new Map<string, UsageEmoji>();
  const add = (key: string, shortcode?: string) => {
    const emoji = usageEmoji(key, shortcode);
    if (emoji) found.set(emoji.key, emoji);
  };
  const text = (value: string) => {
    const withoutUrls = value.replace(/(?:https?:\/\/|mxc:\/\/)\S+/g, '');
    Array.from(withoutUrls.matchAll(unicodePattern)).forEach(([key]) => add(key));
  };
  if (content.format === 'org.matrix.custom.html' && typeof content.formatted_body === 'string') {
    const visit = (nodes: ChildNode[]) => {
      nodes.forEach((node) => {
        if (isText(node)) text(node.data);
        if (!isTag(node)) return;
        if (['mx-reply', 'blockquote', 'pre', 'code', 'script', 'style'].includes(node.name))
          return;
        if (node.name === 'img') {
          if ('data-mx-emoticon' in node.attribs) {
            add(node.attribs.src ?? '', node.attribs.alt || node.attribs.title);
          }
          return;
        }
        visit(node.children);
      });
    };
    visit(parse(content.formatted_body));
  } else if (typeof content.body === 'string') {
    // Matrix plain-text reply fallbacks begin with quote lines and a blank line.
    const body = content.body.replace(/^(?:>[^\n]*\n)+\n/, '');
    text(body);
  }
  return [...found.values()];
}

/** Untrusted account data: ignore malformed records rather than poisoning rank. */
export function readUsageOperations(content: unknown): EmojiUsageOperation[] {
  if (!content || typeof content !== 'object') return [];
  const { operations } = content as { operations?: unknown };
  if (!Array.isArray(operations)) return [];
  const readEmojis = (items: unknown): UsageEmoji[] => {
    if (!Array.isArray(items)) return [];
    const unique = new Map<string, UsageEmoji>();
    items.forEach((item) => {
      if (!item || typeof item.key !== 'string') return;
      const emoji = usageEmoji(
        item.key,
        typeof item.shortcode === 'string' ? item.shortcode : undefined
      );
      if (emoji) unique.set(emoji.key, emoji);
    });
    return [...unique.values()];
  };
  return operations.flatMap((op) => {
    if (
      !op ||
      typeof op.id !== 'string' ||
      typeof op.target !== 'string' ||
      !Number.isFinite(op.at) ||
      op.at < 0 ||
      !['reaction', 'join', 'message', 'edit', 'remove'].includes(op.kind)
    )
      return [];
    return [
      {
        id: op.id,
        target: op.target,
        at: op.at,
        kind: op.kind,
        emojis: readEmojis(op.emojis),
        ...(Array.isArray(op.baseline) ? { baseline: readEmojis(op.baseline) } : {}),
      },
    ];
  });
}

/** Event IDs dedupe retries and copies synced from different writers. */
export function scoreEmojiUsage(operations: EmojiUsageOperation[], now: number): EmojiScore[] {
  type Contribution = UsageEmoji & { at: number; kind: EmojiUsageKind };
  const unique = new Map<string, EmojiUsageOperation>();
  operations.forEach((op) => {
    const previous = unique.get(op.id);
    // Deterministic even when a confirmation was observed in two sessions.
    if (!previous || op.at < previous.at) unique.set(op.id, op);
  });
  const removed = new Set(
    [...unique.values()].filter((op) => op.kind === 'remove').map((op) => op.target)
  );
  const contributions = new Map<string, Map<string, Contribution>>();
  const unlearned = new Map<string, Set<string>>();
  [...unique.values()]
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
    .forEach((op) => {
      if (op.kind === 'remove' || removed.has(op.target) || removed.has(op.id)) return;
      const previous = contributions.get(op.target) ?? new Map<string, Contribution>();
      if (op.kind === 'edit') {
        const baseline =
          unlearned.get(op.target) ??
          new Set(contributions.has(op.target) ? [] : op.baseline?.map((emoji) => emoji.key));
        const next = new Map<string, Contribution>();
        op.emojis.forEach((emoji) => {
          const old = previous.get(emoji.key);
          if (old) next.set(emoji.key, old);
          else if (!baseline.has(emoji.key))
            next.set(emoji.key, { ...emoji, at: op.at, kind: 'message' });
        });
        contributions.set(op.target, next);
        unlearned.set(
          op.target,
          new Set(op.emojis.map((emoji) => emoji.key).filter((key) => baseline.has(key)))
        );
      } else {
        op.emojis.forEach((emoji) =>
          previous.set(emoji.key, { ...emoji, at: op.at, kind: op.kind as EmojiUsageKind })
        );
        contributions.set(op.target, previous);
      }
    });
  const scores = new Map<string, EmojiScore>();
  contributions.forEach((items) =>
    items.forEach((item) => {
      const score = scores.get(item.key) ?? { ...item, reaction: 0, message: 0, lastUsed: 0 };
      const decay = 2 ** (-Math.max(0, now - item.at) / EMOJI_HALF_LIFE);
      score.reaction += EMOJI_WEIGHTS[item.kind].reaction * decay;
      score.message += EMOJI_WEIGHTS[item.kind].message * decay;
      score.lastUsed = Math.max(score.lastUsed, item.at);
      scores.set(item.key, score);
    })
  );
  return [...scores.values()];
}

export const rankEmojiUsage = (scores: EmojiScore[], context: EmojiContext): EmojiScore[] =>
  scores
    .slice()
    .sort(
      (a, b) => b[context] - a[context] || b.lastUsed - a.lastUsed || a.key.localeCompare(b.key)
    );
