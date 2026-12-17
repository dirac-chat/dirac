import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/**
 * The newest emoji release the bundled font draws (`Twemoji.Mozilla.v15.1.0`,
 * `src/index.css`). Emoji the data knows from later releases would show as
 * a box with their code, so the board leaves them out, skin tones included.
 */
export const FONT_EMOJI_VERSION = 15.1;

/**
 * Shortcodes emojibase-data 18 renamed, kept as search aliases so that a name
 * people learned still finds its emoji. The new name is the one shown.
 * plugins/emoji.test.ts fails if a shortcode of an earlier release no longer
 * finds its emoji, which is when this list needs another entry.
 */
const RENAMED_SHORTCODES = {
  '1F6B6-200D-27A1-FE0F': ['person_walking_right'],
  '1F6B6-200D-2640-FE0F-200D-27A1-FE0F': ['woman_walking_right'],
  '1F6B6-200D-2642-FE0F-200D-27A1-FE0F': ['man_walking_right'],
  '1F9CE-200D-27A1-FE0F': ['person_kneeling_right'],
  '1F9CE-200D-2640-FE0F-200D-27A1-FE0F': ['woman_kneeling_right'],
  '1F9CE-200D-2642-FE0F-200D-27A1-FE0F': ['man_kneeling_right'],
  '1F9D1-200D-1F9AF-200D-27A1-FE0F': ['person_with_white_cane_right'],
  '1F468-200D-1F9AF-200D-27A1-FE0F': ['man_with_white_cane_right'],
  '1F469-200D-1F9AF-200D-27A1-FE0F': ['woman_with_white_cane_right'],
  '1F9D1-200D-1F9BC-200D-27A1-FE0F': ['person_in_motorized_wheelchair_right'],
  '1F468-200D-1F9BC-200D-27A1-FE0F': ['man_in_motorized_wheelchair_right'],
  '1F469-200D-1F9BC-200D-27A1-FE0F': ['woman_in_motorized_wheelchair_right'],
  '1F9D1-200D-1F9BD-200D-27A1-FE0F': ['person_in_manual_wheelchair_right'],
  '1F468-200D-1F9BD-200D-27A1-FE0F': ['man_in_manual_wheelchair_right'],
  '1F469-200D-1F9BD-200D-27A1-FE0F': ['woman_in_manual_wheelchair_right'],
  '1F3C3-200D-27A1-FE0F': ['person_running_right'],
  '1F3C3-200D-2640-FE0F-200D-27A1-FE0F': ['woman_running_right'],
  '1F3C3-200D-2642-FE0F-200D-27A1-FE0F': ['man_running_right'],
  '1F9D1-200D-1F9D1-200D-1F9D2': ['family_aac'],
  '1F9D1-200D-1F9D1-200D-1F9D2-200D-1F9D2': ['family_aacc'],
  '1F9D1-200D-1F9D2': ['family_ac'],
  '1F9D1-200D-1F9D2-200D-1F9D2': ['family_acc'],
};

const TONE_SUFFIX = {
  '1F3FB': '_tone1',
  '1F3FC': '_tone2',
  '1F3FD': '_tone3',
  '1F3FE': '_tone4',
  '1F3FF': '_tone5',
};

const TONE_RE = /-(1F3F[B-F])\b/g;

function getGroupIndex(group) {
  if (group === 0 || group === 1) return 0;
  if (group === 3) return 1;
  if (group === 4) return 2;
  if (group === 6) return 3;
  if (group === 5) return 4;
  if (group === 7) return 5;
  if (group === 8 || typeof group === 'undefined') return 6;
  if (group === 9) return 7;
  return undefined;
}

const stripFe0f = (value) => value.replace(/\uFE0F/g, '');

const unicodeToHex = (value) =>
  [...value].map((ch) => ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')).join('-');

const hexToUnicode = (hex) =>
  String.fromCodePoint(...hex.split('-').map((part) => Number.parseInt(part, 16)));

let cachedRaw;
function loadRawData() {
  if (cachedRaw) return cachedRaw;
  const compact = require('emojibase-data/en/compact.json');
  const joypixels = require('emojibase-data/en/shortcodes/joypixels.json');
  const emojibase = require('emojibase-data/en/shortcodes/emojibase.json');
  const versions = require('emojibase-data/versions/emoji.json');
  const undrawable = new Set(
    Object.entries(versions)
      .filter(([version]) => Number(version) > FONT_EMOJI_VERSION)
      .flatMap(([, hexcodes]) => hexcodes)
  );
  cachedRaw = { compact, joypixels, emojibase, undrawable };
  return cachedRaw;
}

/**
 * Compact synchronous lookup payload used at startup by `getShortcodeFor` and
 * `recentEmojiList`, replacing 1 MB of raw emojibase-data JSON with ~71 KB.
 */
export function compileEmojiShortcodes() {
  const { compact, joypixels, emojibase, undrawable } = loadRawData();
  const primaryOf = (hex) => {
    const sc = joypixels[hex] || emojibase[hex];
    return Array.isArray(sc) ? sc[0] : sc;
  };

  const allHex = new Set([...Object.keys(joypixels), ...Object.keys(emojibase)]);
  const skinSet = new Set();
  for (const data of compact) {
    if (data.skins) {
      for (const skin of data.skins) skinSet.add(skin.hexcode);
    }
  }

  // Base table: non-skin hexcode -> primary shortcode
  const b = {};
  for (const hex of allHex) {
    if (!skinSet.has(hex)) {
      const primary = primaryOf(hex);
      if (primary) b[hex] = primary;
    }
  }

  // Group skin-tone shortcodes by stripped hexcode to infer compact templates
  const byStripped = new Map();
  for (const hex of allHex) {
    if (!skinSet.has(hex)) continue;
    const tones = [];
    const stripped = hex.replace(TONE_RE, (_, tone) => {
      tones.push(TONE_SUFFIX[tone]);
      return '';
    });
    let list = byStripped.get(stripped);
    if (!list) {
      list = [];
      byStripped.set(stripped, list);
    }
    list.push({ hex, tones, sc: primaryOf(hex) });
  }

  const tryDefault = (stripped, tones) => {
    const base =
      b[stripped] ?? b[`${stripped}-FE0F`] ?? b[stripped.replace('-200D-', '-FE0F-200D-')];
    return base ? `${base}${tones.join('')}` : undefined;
  };

  const t = {};
  const e = {};
  for (const [stripped, items] of byStripped) {
    if (items.every(({ tones, sc }) => tryDefault(stripped, tones) === sc)) continue;

    const first = items[0];
    let tpl = first.sc;
    let ok = false;
    if (tpl && first.tones.length === 1 && tpl.includes(first.tones[0])) {
      tpl = tpl.replace(first.tones[0], '$1');
      ok = true;
    } else if (tpl && first.tones.length === 2) {
      const i1 = tpl.indexOf(first.tones[0]);
      const i2 = i1 >= 0 ? tpl.indexOf(first.tones[1], i1 + first.tones[0].length) : -1;
      if (i1 >= 0 && i2 >= 0) {
        tpl =
          tpl.slice(0, i1) +
          '$1' +
          tpl.slice(i1 + first.tones[0].length, i2) +
          '$2' +
          tpl.slice(i2 + first.tones[1].length);
        ok = true;
      }
    }

    if (
      ok &&
      items.every(({ tones, sc }) => {
        let out = tpl.replace('$1', tones[0] ?? '');
        if (tones[1]) out = out.replace('$2', tones[1]);
        return out === sc;
      })
    ) {
      t[stripped] = tpl;
    } else {
      for (const { hex, sc } of items) {
        if (sc) e[hex] = sc;
      }
    }
  }

  // Compact metadata for recent-emoji synchronous resolution
  const x = [];
  const f = [];
  const k = [];
  const m = {};
  const s = {};
  const baseByNormHex = new Map();

  for (const data of compact) {
    const sc = joypixels[data.hexcode] || emojibase[data.hexcode];
    const hasShortcode = !!sc && (!Array.isArray(sc) || sc.length > 0);
    const drawable =
      !undrawable.has(data.hexcode) && getGroupIndex(data.group) !== undefined && hasShortcode;

    if (!drawable) {
      if (b[data.hexcode]) x.push(data.hexcode);
      continue;
    }

    const shortcode = Array.isArray(sc) ? sc[0] : sc;
    if (hexToUnicode(data.hexcode) !== data.unicode) {
      f.push(data.hexcode);
    }

    const drawableSkins = data.skins
      ? data.skins.filter((skin) => !undrawable.has(skin.hexcode))
      : [];
    const hasSkins = drawableSkins.length > 0;
    if (hasSkins) k.push(data.hexcode);

    baseByNormHex.set(unicodeToHex(stripFe0f(data.unicode)), {
      baseHex: data.hexcode,
      uniHex: unicodeToHex(data.unicode),
      shortcode,
      hasSkins,
    });
  }

  for (const data of compact) {
    if (undrawable.has(data.hexcode) || !data.skins) continue;
    const sc = joypixels[data.hexcode] || emojibase[data.hexcode];
    if (!sc || (Array.isArray(sc) && sc.length === 0)) continue;
    if (getGroupIndex(data.group) === undefined) continue;
    const shortcode = Array.isArray(sc) ? sc[0] : sc;

    for (const skin of data.skins) {
      if (undrawable.has(skin.hexcode)) continue;
      const skinNormHex = unicodeToHex(stripFe0f(skin.unicode));
      const tones = [];
      const stripped = skinNormHex.replace(TONE_RE, (_, tone) => {
        tones.push(tone);
        return '';
      });
      const base = baseByNormHex.get(stripped);
      if (tones.length === 1 && base && base.hasSkins && base.baseHex === data.hexcode) {
        const baseParts = base.uniHex.split('-');
        const skinParts = skinNormHex.split('-');
        const reconstructed = [];
        for (let i = 0; i < baseParts.length; i += 1) {
          const part = baseParts[i];
          if (part === 'FE0F') {
            if (i === 1 && skinParts[1] === tones[0]) continue;
            reconstructed.push('FE0F');
          } else {
            reconstructed.push(part);
            if (i === 0) reconstructed.push(tones[0]);
          }
        }
        if (reconstructed.join('-') === unicodeToHex(skin.unicode)) continue;
      }

      const skinUniHex = unicodeToHex(skin.unicode);
      const skelParts = [];
      let tIdx = 0;
      for (const part of skinUniHex.split('-')) {
        if (TONE_SUFFIX[part]) {
          tIdx += 1;
          skelParts.push(`$${tIdx}`);
        } else {
          skelParts.push(part);
        }
      }
      const skelTemplate = skelParts.join('-');
      if (!m[stripped]) {
        m[stripped] = [shortcode, skelTemplate];
      } else if (m[stripped][0] !== shortcode || m[stripped][1] !== skelTemplate) {
        s[skinNormHex] = [skinUniHex, shortcode];
      }
    }
  }

  return { b, t, e, x, f, k, m, s };
}

/**
 * Pre-filtered (Emoji <= 15.1) and pre-merged catalog tuples for the lazy
 * picker/search chunk. Drops `versions/emoji.json`, shadowed shortcodes, and
 * unused `tags`/`order`/`emoticon` fields.
 */
export function compileEmojiCatalog() {
  const { compact, joypixels, emojibase, undrawable } = loadRawData();
  const entries = [];

  for (const data of compact) {
    if (undrawable.has(data.hexcode)) continue;
    const groupIndex = getGroupIndex(data.group);
    if (groupIndex === undefined) continue;

    const myShortCodes = joypixels[data.hexcode] || emojibase[data.hexcode];
    if (!myShortCodes) continue;
    if (Array.isArray(myShortCodes) && myShortCodes.length === 0) continue;

    const shortcode = Array.isArray(myShortCodes) ? myShortCodes[0] : myShortCodes;
    const aliases = RENAMED_SHORTCODES[data.hexcode];
    let shortcodes = Array.isArray(myShortCodes) ? myShortCodes : data.shortcodes;
    if (aliases) shortcodes = [...(shortcodes ?? [shortcode]), ...aliases];

    const skins = data.skins
      ? data.skins
          .filter((skin) => !undrawable.has(skin.hexcode))
          .map((skin) => [skin.hexcode, skin.unicode, skin.label])
      : undefined;

    const tuple = [groupIndex, data.hexcode, data.unicode, data.label, shortcode];
    if (shortcodes || (skins && skins.length > 0)) {
      tuple.push(shortcodes);
    }
    if (skins && skins.length > 0) {
      tuple.push(skins);
    }
    entries.push(tuple);
  }

  return entries;
}
