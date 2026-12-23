import { useEffect, useState } from 'react';
import { CompactEmoji, fromUnicodeToHexcode } from 'emojibase';
import { compiledEmojiShortcodes } from './emoji-shortcodes.data';

// The names of all emoji are part of the start of the app; what the board and
// the searches need beside them is large, and loads once it is wanted.

/** An ordinary emoji, with the name it is shown by. */
export type IEmoji = CompactEmoji & { shortcode: string };

export enum EmojiGroupId {
  People = 'People',
  Nature = 'Nature',
  Food = 'Food',
  Activity = 'Activity',
  Travel = 'Travel',
  Object = 'Object',
  Symbol = 'Symbol',
  Flag = 'Flag',
}

export type IEmojiGroup = { id: EmojiGroupId; order: number; emojis: IEmoji[] };

type EmojiCatalog = {
  emojis: IEmoji[];
  emojiGroups: IEmojiGroup[];
  /** Every emoji, the ones with a skin tone too, by its characters without `FE0F`. */
  nativeEmojiByKey: Map<string, IEmoji>;
};

// Names

// How the names are kept: `emojiDataBuilder.mjs`.
const {
  b: names,
  t: tonedNames,
  e: otherNames,
  x: undrawable,
  f: withSelector,
  k: withTones,
  m: tonedForms,
  s: otherForms,
} = compiledEmojiShortcodes;

const TONES = ['1F3FB', '1F3FC', '1F3FD', '1F3FE', '1F3FF'];
const TONE = /-(1F3F[B-F])\b/g;

/** A hexcode without its skin tones, and the tones. */
const splitTones = (hexcode: string): [string, string[]] => {
  const tones: string[] = [];
  const base = hexcode.replace(TONE, (_, tone: string) => {
    tones.push(tone);
    return '';
  });
  return [base, tones];
};

/** Puts the first value in the place of `$1`, the second in that of `$2`. */
const fill = (template: string, values: string[]): string =>
  template.replace(/\$([12])/g, (_, place: string) => values[Number(place) - 1] ?? '');

/** The shortcode of an emoji by its hexcode: `thumbsup_tone1` for `1F44D-1F3FB`. */
export const getShortcodeFor = (hexcode: string): string | undefined => {
  const own = otherNames[hexcode] ?? names[hexcode];
  if (own) return own;
  const [base, tones] = splitTones(hexcode);
  if (tones.length === 0) return undefined;
  const endings = tones.map((tone) => `_tone${TONES.indexOf(tone) + 1}`);
  const template = tonedNames[base];
  if (template) return fill(template, endings);
  const name = names[base] ?? names[`${base}-FE0F`] ?? names[base.replace('-200D-', '-FE0F-200D-')];
  return name && name + endings.join('');
};

export const getHexcodeForEmoji = fromUnicodeToHexcode;

// The whole data

let loaded: EmojiCatalog | undefined;
let loading: Promise<EmojiCatalog> | undefined;

export const registerEmojiCatalog = (catalog: EmojiCatalog): void => {
  loaded = catalog;
};

/** The emoji data if it is there; never loads it. */
export const getLoadedEmojiCatalog = (): EmojiCatalog | undefined => loaded;

/** The emoji data, loaded once for all. After a failed load the next call tries again. */
export const loadEmojiCatalog = (): Promise<EmojiCatalog> => {
  if (loaded) return Promise.resolve(loaded);
  loading ??= import('./emoji-catalog').then(
    ({ emojis, emojiGroups, nativeEmojiByKey }) => {
      loaded ??= { emojis, emojiGroups, nativeEmojiByKey };
      return loaded;
    },
    (error) => {
      loading = undefined;
      throw error;
    }
  );
  return loading;
};

/** The emoji data, which loads once `enabled`; undefined until it is there. */
export const useEmojiCatalog = (enabled = true): EmojiCatalog | undefined => {
  const [, arrive] = useState(loaded);
  useEffect(() => {
    if (!enabled) return undefined;
    let mounted = true;
    loadEmojiCatalog().then(
      (catalog) => {
        if (mounted) arrive(catalog);
      },
      // Whoever needs it next loads it again.
      () => undefined
    );
    return () => {
      mounted = false;
    };
  }, [enabled]);
  return loaded;
};

// One emoji without the whole data

const hexcodeOf = (text: string): string =>
  Array.from(text, (character) =>
    (character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')
  ).join('-');

const charactersOf = (hexcode: string): string =>
  String.fromCodePoint(...hexcode.split('-').map((part) => parseInt(part, 16)));

const withoutSelectors = (hexcode: string): string => hexcode.replace(/-FE0F/g, '');

type Form = { hexcode: string; name: string; tones: boolean };
let forms: Map<string, Form> | undefined;

/** The emoji that can be drawn, those without a skin tone, by hexcode without `FE0F`. */
const drawable = (): Map<string, Form> => {
  if (forms) return forms;
  const left = new Set(undrawable);
  const toned = new Set(withTones);
  forms = new Map(
    Object.entries(names)
      .filter(([hexcode]) => !left.has(hexcode))
      .map(([hexcode, name]) => [
        withoutSelectors(hexcode),
        { hexcode, name, tones: toned.has(hexcode) },
      ])
  );
  return forms;
};

const plainEmoji = (key: string): IEmoji | undefined => {
  const form = drawable().get(key);
  if (!form) return undefined;
  const selector = withSelector.includes(form.hexcode) ? '\uFE0F' : '';
  return {
    hexcode: form.hexcode,
    unicode: charactersOf(form.hexcode) + selector,
    label: form.name.replace(/_/g, ' '),
    shortcode: form.name,
  };
};

/** The hexcode with this tone and the name without it; the first person or hand has the tone. */
const withTone = (base: string, tone: string): [string, string] | undefined => {
  const form = drawable().get(base);
  if (!form?.tones) return undefined;
  // The tone takes the place of a selector right after the first character.
  const [first, ...rest] = form.hexcode.replace(/^([^-]+)-FE0F/, '$1').split('-');
  return [[first, tone, ...rest].join('-'), form.name];
};

const tonedEmoji = (key: string): IEmoji | undefined => {
  const [base, tones] = splitTones(key);
  if (tones.length === 0) return undefined;
  const form = tonedForms[base];
  const [hexcode, name] =
    otherForms[key] ?? (form && [fill(form[1], tones), form[0]]) ?? withTone(base, tones[0]) ?? [];
  // A tone too many, or where none belongs, makes another emoji or none.
  if (!hexcode || !name || withoutSelectors(hexcode) !== key) return undefined;
  return {
    hexcode,
    unicode: charactersOf(hexcode),
    label: name.replace(/_/g, ' '),
    shortcode: name,
  };
};

const known = new Map<string, IEmoji>();

/**
 * An emoji by its characters without `FE0F`, at once: as the emoji data has
 * it, or, before that is there, with its name in place of its label. One with
 * a skin tone has the shortcode of the emoji without.
 */
export const lookupRecentNativeEmoji = (normalizedKey: string): IEmoji | undefined => {
  if (loaded) return loaded.nativeEmojiByKey.get(normalizedKey);
  const before = known.get(normalizedKey);
  if (before) return before;
  const key = hexcodeOf(normalizedKey);
  const emoji = plainEmoji(key) ?? tonedEmoji(key);
  if (emoji) known.set(normalizedKey, emoji);
  return emoji;
};
