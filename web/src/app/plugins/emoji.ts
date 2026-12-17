import { useEffect, useState } from 'react';
import { CompactEmoji, fromUnicodeToHexcode } from 'emojibase';
import { compiledEmojiShortcodes } from './emoji-shortcodes.data';

export type IEmoji = CompactEmoji & {
  shortcode: string;
};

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

export type IEmojiGroup = {
  id: EmojiGroupId;
  order: number;
  emojis: IEmoji[];
};

export type EmojiCatalog = {
  emojis: IEmoji[];
  emojiGroups: IEmojiGroup[];
  nativeEmojiByKey: Map<string, IEmoji>;
};

const TONE_SUFFIX: Record<string, string> = {
  '1F3FB': '_tone1',
  '1F3FC': '_tone2',
  '1F3FD': '_tone3',
  '1F3FE': '_tone4',
  '1F3FF': '_tone5',
};

const TONE_RE = /-(1F3F[B-F])\b/g;

export const getShortcodeFor = (hexcode: string): string | undefined => {
  const { b, t, e } = compiledEmojiShortcodes;
  const direct = b[hexcode] ?? e[hexcode];
  if (direct) return direct;

  const tones: string[] = [];
  const stripped = hexcode.replace(TONE_RE, (_, tone: string) => {
    tones.push(TONE_SUFFIX[tone]);
    return '';
  });
  if (tones.length === 0) return undefined;

  const template = t[stripped];
  if (template) {
    let out = template.replace('$1', tones[0] ?? '');
    if (tones[1]) out = out.replace('$2', tones[1]);
    return out;
  }

  const base = b[stripped] ?? b[`${stripped}-FE0F`] ?? b[stripped.replace('-200D-', '-FE0F-200D-')];
  return base ? `${base}${tones.join('')}` : undefined;
};

export const getHexcodeForEmoji = fromUnicodeToHexcode;

// --- Lazy full catalog cache ---
let loadedCatalog: EmojiCatalog | undefined;
let catalogPromise: Promise<EmojiCatalog> | undefined;

/** Registers the full catalog once its lazy chunk has been evaluated. */
export const registerEmojiCatalog = (catalog: EmojiCatalog): void => {
  loadedCatalog = catalog;
};

/** Returns the full catalog synchronously if its lazy chunk is already loaded. */
export const getLoadedEmojiCatalog = (): EmojiCatalog | undefined => loadedCatalog;

/** Loads the full emoji catalog chunk on demand, caching it for instant reuse. */
export const loadEmojiCatalog = (): Promise<EmojiCatalog> => {
  if (loadedCatalog) return Promise.resolve(loadedCatalog);
  if (!catalogPromise) {
    catalogPromise = import('./emoji-catalog')
      .then((mod) => {
        const catalog: EmojiCatalog = {
          emojis: mod.emojis,
          emojiGroups: mod.emojiGroups,
          nativeEmojiByKey: mod.nativeEmojiByKey,
        };
        loadedCatalog = catalog;
        return catalog;
      })
      .catch((error) => {
        catalogPromise = undefined;
        throw error;
      });
  }
  return catalogPromise;
};

/**
 * React hook for on-demand consumers of the full emoji catalog. Returns the
 * cached catalog immediately when already loaded; otherwise triggers a single
 * lazy load when `enabled` becomes true and keeps the loaded value.
 */
export const useEmojiCatalog = (enabled = true): EmojiCatalog | undefined => {
  const [catalog, setCatalog] = useState<EmojiCatalog | undefined>(() => loadedCatalog);

  useEffect(() => {
    if (!enabled || catalog) return undefined;
    if (loadedCatalog) {
      setCatalog(loadedCatalog);
      return undefined;
    }
    let cancelled = false;
    loadEmojiCatalog()
      .then((loaded) => {
        if (!cancelled) setCatalog(loaded);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [enabled, catalog]);

  return catalog ?? loadedCatalog;
};

// --- Lightweight synchronous lookup for recent emoji before catalog loads ---
type BaseRecentEntry = {
  hexcode: string;
  uniHex: string;
  shortcode: string;
  hasSkins: boolean;
};

let recentIndex: Map<string, BaseRecentEntry> | undefined;

const unicodeToHex = (value: string): string =>
  Array.from(value, (ch) =>
    (ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')
  ).join('-');

const hexToUnicode = (hex: string): string =>
  String.fromCodePoint(...hex.split('-').map((part) => Number.parseInt(part, 16)));

const getRecentIndex = (): Map<string, BaseRecentEntry> => {
  if (recentIndex) return recentIndex;
  const { b, x, f, k } = compiledEmojiShortcodes;
  const excluded = new Set(x);
  const needsTrailingFe0f = new Set(f);
  const withSkins = new Set(k);
  const index = new Map<string, BaseRecentEntry>();

  Object.entries(b).forEach(([hexcode, shortcode]) => {
    if (excluded.has(hexcode)) return;
    const uniHex = needsTrailingFe0f.has(hexcode) ? `${hexcode}-FE0F` : hexcode;
    const normHex = uniHex.replace(/-FE0F/g, '');
    index.set(normHex, {
      hexcode,
      uniHex,
      shortcode,
      hasSkins: withSkins.has(hexcode),
    });
  });

  recentIndex = index;
  return index;
};

const lightEmojiCache = new Map<string, IEmoji>();

const makeLightEmoji = (hexcode: string, uniHex: string, shortcode: string): IEmoji => {
  const cached = lightEmojiCache.get(uniHex);
  if (cached) return cached;
  const entry: IEmoji = {
    hexcode,
    unicode: hexToUnicode(uniHex),
    label: shortcode.replace(/_/g, ' '),
    shortcode,
  };
  lightEmojiCache.set(uniHex, entry);
  return entry;
};

/**
 * Resolves a normalized native emoji key (without U+FE0F) synchronously.
 * Uses the full catalog entry when loaded, otherwise resolves from the
 * compact startup shortcode table with identical canonical unicode & shortcode.
 */
export const lookupRecentNativeEmoji = (normalizedKey: string): IEmoji | undefined => {
  if (!normalizedKey) return undefined;
  if (loadedCatalog) return loadedCatalog.nativeEmojiByKey.get(normalizedKey);

  const normHex = unicodeToHex(normalizedKey);
  const index = getRecentIndex();

  const base = index.get(normHex);
  if (base) return makeLightEmoji(base.hexcode, base.uniHex, base.shortcode);

  const { m, s } = compiledEmojiShortcodes;
  const special = s[normHex];
  if (special) return makeLightEmoji(special[0], special[0], special[1]);

  const tones: string[] = [];
  const stripped = normHex.replace(TONE_RE, (_, tone: string) => {
    tones.push(tone);
    return '';
  });
  if (tones.length === 0) return undefined;

  if (tones.length === 1) {
    const skinBase = index.get(stripped);
    if (skinBase && skinBase.hasSkins) {
      const baseParts = skinBase.uniHex.split('-');
      const skinParts = normHex.split('-');
      const reconstructed: string[] = [];
      for (let i = 0; i < baseParts.length; i += 1) {
        const part = baseParts[i];
        if (part === 'FE0F') {
          if (!(i === 1 && skinParts[1] === tones[0])) reconstructed.push('FE0F');
        } else {
          reconstructed.push(part);
          if (i === 0) reconstructed.push(tones[0]);
        }
      }
      const uniHex = reconstructed.join('-');
      // Only match when the tone appeared at the standard base position.
      if (uniHex.replace(/-FE0F/g, '') === normHex) {
        return makeLightEmoji(uniHex, uniHex, skinBase.shortcode);
      }
    }
  }

  const multi = m[stripped];
  if (multi && tones.length === 2) {
    const [shortcode, template] = multi;
    const uniHex = template.replace('$1', tones[0]).replace('$2', tones[1]);
    if (uniHex.replace(/-FE0F/g, '') === normHex) {
      return makeLightEmoji(uniHex, uniHex, shortcode);
    }
  }

  return undefined;
};
