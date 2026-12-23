import sanitizeHtml, { Attributes, IOptions, Tag } from 'sanitize-html';
import { fromMatrixUri } from '../plugins/matrix-to';

const ESCAPED: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** A text as it is written in HTML. */
export const sanitizeText = (text: string): string =>
  text.replace(/[&<>"']/g, (sign) => ESCAPED[sign]);

/** Tags whose start ends an open paragraph, or that are laid out on their own. */
const BLOCKS =
  'h1 h2 h3 h4 h5 h6 p div blockquote pre ul ol li table caption thead tbody tr th td hr details summary';
/** Tags that a browser opens again in what follows a paragraph it ended. */
const FORMATS = 'a b code del em font i s strike strong u';
const OTHERS = 'br img span sub sup';

const blocks = new Set(BLOCKS.split(' '));
const formats = new Set(FORMATS.split(' '));

/** Deeper than this only the words stay. */
const MAX_DEPTH = 100;
/** The cleaner stops within deeper markup, so it is not used in part. */
const UNREADABLE_DEPTH = 1000;
/** How many blocks may stand in open formats, each block counted for each format. */
const MAX_FORMATTED_BLOCKS = 10_000;

const LINK = /^(?:https?|ftp|mailto|magnet):/i;
const HEX_COLOR = /^#(?:[0-9a-f]{3}){1,2}$/i;

const linkTo = (href: string): Attributes => ({
  href,
  target: '_blank',
  rel: 'noopener noreferrer',
});

/** The attributes among these that the tag has. */
const kept = (attribs: Attributes, ...names: string[]): Attributes =>
  Object.fromEntries(names.filter((name) => name in attribs).map((name) => [name, attribs[name]]));

const cleanLink = (attribs: Attributes): Attributes => {
  const href = /^matrix:/i.test(attribs.href) ? fromMatrixUri(attribs.href) : attribs.href;
  return href && LINK.test(href) ? { ...linkTo(href), ...kept(attribs, 'data-md') } : {};
};

const cleanColors = (attribs: Attributes): Attributes => {
  const colors = [
    ['background-color', 'data-mx-bg-color'],
    ['color', 'data-mx-color'],
  ].filter(([, name]) => HEX_COLOR.test(attribs[name]));
  if (colors.length === 0) return {};
  return {
    ...kept(attribs, ...colors.map(([, name]) => name)),
    style: colors.map(([property, name]) => `${property}:${attribs[name]}`).join(';'),
  };
};

const cleanPicture = (attribs: Attributes, inLink: boolean): Tag => {
  const { src, alt = '', title } = attribs;
  if (src?.startsWith('mxc://')) {
    const attributes = kept(attribs, 'alt', 'title', 'width', 'height', 'data-mx-emoticon');
    return { tagName: 'img', attribs: { src, ...attributes } };
  }
  if (inLink || !/^https?:/i.test(src)) return { tagName: 'span', attribs: {}, text: alt };
  return { tagName: 'a', attribs: linkTo(src), text: alt || title || src };
};

const cleanTag = (tagName: string, attribs: Attributes): Tag => {
  switch (tagName) {
    case 'a':
      return { tagName, attribs: cleanLink(attribs) };
    case 'img':
      // Only what `cleanPicture` left.
      return { tagName, attribs };
    case 'font':
      return {
        tagName,
        attribs: { ...kept(attribs, 'color', 'data-md'), ...cleanColors(attribs) },
      };
    case 'span':
      return {
        tagName,
        attribs: {
          ...kept(attribs, 'data-mx-spoiler', 'data-mx-maths', 'data-md'),
          ...cleanColors(attribs),
        },
      };
    case 'div':
      return { tagName, attribs: kept(attribs, 'data-mx-maths', 'data-md') };
    case 'ol':
      return { tagName, attribs: kept(attribs, 'start', 'type', 'data-md') };
    case 'code': {
      const language = attribs.class?.split(/\s+/).find((name) => /^language-./.test(name));
      return {
        tagName,
        attribs: {
          ...(language && { class: language }),
          ...kept(attribs, 'data-label', 'data-md'),
        },
      };
    }
    default:
      return { tagName, attribs: kept(attribs, 'data-md') };
  }
};

const OPTIONS: IOptions = {
  allowedTags: [BLOCKS, FORMATS, OTHERS].join(' ').split(' '),
  // `cleanTag` leaves only what may stay.
  allowedAttributes: false,
  parseStyleAttributes: false,
  allowedSchemes: ['http', 'https', 'ftp', 'mailto', 'magnet'],
  allowedSchemesByTag: { img: ['mxc'] },
  allowProtocolRelative: false,
  disallowedTagsMode: 'discard',
  nonTextTags: ['style', 'script', 'textarea', 'option', 'noscript', 'mx-reply'],
  nestingLimit: MAX_DEPTH,
};

type OpenTag = { name: string; start: number; end: number; blocks: number };

/**
 * Takes off the formats that hold a great many blocks. Where a paragraph ends
 * within open formats a browser opens every one of them again in each block
 * after it, so a short text could make a page of millions of elements.
 */
const withoutWideFormats = (clean: string): string => {
  const open: OpenTag[] = [];
  const wide: [number, number][] = [];
  let count = 0;
  let opened = 0;
  // In cleaned HTML every tag is closed, in order, and `<` begins nothing but a tag.
  Array.from(clean.matchAll(/<(\/?)([a-z0-9]+)[^>]*>/g)).forEach((match) => {
    const [tag, closes, name] = match;
    const start = match.index;
    const end = start + tag.length;
    if (blocks.has(name) && !closes) {
      opened += 1;
      count += open.reduce((sum, one) => sum + Number(formats.has(one.name)), 0);
    }
    if (tag.endsWith(' />')) return;
    if (!closes) {
      open.push({ name, start, end, blocks: opened });
      return;
    }
    const begun = open.pop();
    if (begun && formats.has(name) && opened > begun.blocks) {
      wide.push([begun.start, begun.end], [start, end]);
    }
  });
  if (count <= MAX_FORMATTED_BLOCKS) return clean;
  let from = 0;
  const parts = wide
    .sort(([one], [other]) => one - other)
    .map(([start, end]) => {
      const part = clean.slice(from, start);
      from = end;
      return part;
    });
  return parts.join('') + clean.slice(from);
};

/**
 * Formatted text with only the tags and attributes that a message may have.
 * Nothing of it when it is nested too deep to be read whole.
 */
export const sanitizeCustomHtml = (customHtml: string): string => {
  let depth = 0;
  let deepest = 0;
  let links = 0;
  const clean = sanitizeHtml(customHtml, {
    ...OPTIONS,
    onOpenTag: (name) => {
      depth += 1;
      deepest = Math.max(deepest, depth);
      if (name === 'a') links += 1;
    },
    onCloseTag: (name) => {
      depth -= 1;
      if (name === 'a') links -= 1;
    },
    // What the first makes goes through the second.
    transformTags: { img: (_, attribs) => cleanPicture(attribs, links > 0), '*': cleanTag },
  });
  return deepest < UNREADABLE_DEPTH ? withoutWideFormats(clean) : '';
};
