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

/** Tags that a browser opens again in what follows a paragraph it ended. */
const FORMATS = 'a b code em font i s strike strong u';
const OTHERS =
  'h1 h2 h3 h4 h5 h6 p div blockquote pre ul ol li table caption thead tbody tr th td hr details ' +
  'summary br del img span sub sup';

const formats = new Set(FORMATS.split(' '));
/** Tags that say which signs of Markdown they were typed with. */
const typed = new Set(
  'a blockquote code del em h1 h2 h3 h4 h5 h6 i ol pre s span strong u ul'.split(' ')
);

/** Deeper than this only the words stay. */
const MAX_DEPTH = 100;
/** The cleaner stops within deeper markup, so it is not used in part. */
const UNREADABLE_DEPTH = 1000;
/** How many tags may stand in open formats, each tag counted for each format. */
const MAX_FORMATTED_TAGS = 30_000;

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
  return href && LINK.test(href.trim()) ? linkTo(href) : {};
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

const cleanPicture = (attribs: Attributes): Tag => {
  const { src, alt } = attribs;
  if (!src) return { tagName: 'span', attribs: {}, text: alt ?? '' };
  if (!src.startsWith('mxc://')) {
    return { tagName: 'a', attribs: LINK.test(src) ? linkTo(src) : {}, text: alt || src };
  }
  const attributes = kept(attribs, 'alt', 'title', 'width', 'height', 'data-mx-emoticon');
  return { tagName: 'img', attribs: { src, ...attributes } };
};

/** The attributes of a tag that mean something for a message. */
const cleanAttributes = (tagName: string, attribs: Attributes): Attributes => {
  switch (tagName) {
    case 'a':
      return cleanLink(attribs);
    case 'img':
      // Only what `cleanPicture` left.
      return attribs;
    case 'font':
      return { ...kept(attribs, 'color'), ...cleanColors(attribs) };
    case 'span':
      return { ...kept(attribs, 'data-mx-spoiler', 'data-mx-maths'), ...cleanColors(attribs) };
    case 'div':
      return kept(attribs, 'data-mx-maths');
    case 'ol':
      return kept(attribs, 'start', 'type');
    case 'code': {
      const languages = attribs.class?.split(/\s+/).filter((name) => name.startsWith('language-'));
      return {
        ...(languages?.length && { class: languages.join(' ') }),
        ...kept(attribs, 'data-label'),
      };
    }
    default:
      return {};
  }
};

const cleanTag = (tagName: string, attribs: Attributes): Tag => ({
  tagName,
  attribs: {
    ...cleanAttributes(tagName, attribs),
    ...(typed.has(tagName) && kept(attribs, 'data-md')),
  },
});

const OPTIONS: IOptions = {
  allowedTags: [FORMATS, OTHERS].join(' ').split(' '),
  // `cleanTag` leaves only what may stay.
  allowedAttributes: false,
  parseStyleAttributes: false,
  allowedSchemes: ['http', 'https', 'ftp', 'mailto', 'magnet'],
  allowedSchemesByTag: { img: ['mxc'] },
  allowProtocolRelative: false,
  disallowedTagsMode: 'discard',
  nonTextTags: ['style', 'script', 'textarea', 'option', 'noscript', 'mx-reply'],
  nestingLimit: MAX_DEPTH,
  // What the first makes goes through the second.
  transformTags: { img: (_, attribs) => cleanPicture(attribs), '*': cleanTag },
};

/**
 * Takes off all formats where a great many tags stand in them. Where a paragraph
 * ends within open formats a browser opens every one of them again in each block
 * after it, so a short text could make a page of millions of elements.
 */
const withoutWideFormats = (clean: string): string => {
  let open = 0;
  let count = 0;
  // In cleaned HTML every tag is closed, in order, and `<` begins nothing but a tag.
  const bare = clean.replace(/<(\/?)([a-z0-9]+)[^>]*>/g, (tag, closes, name) => {
    count += open;
    if (!formats.has(name)) return tag;
    open += closes ? -1 : 1;
    return '';
  });
  return count > MAX_FORMATTED_TAGS ? bare : clean;
};

/**
 * Formatted text with only the tags and attributes that a message may have.
 * Nothing of it when it is nested too deep to be read whole.
 */
export const sanitizeCustomHtml = (customHtml: string): string => {
  let depth = 0;
  let deepest = 0;
  const clean = sanitizeHtml(customHtml, {
    ...OPTIONS,
    onOpenTag: () => {
      depth += 1;
      deepest = Math.max(deepest, depth);
    },
    onCloseTag: () => {
      depth -= 1;
    },
  });
  return deepest < UNREADABLE_DEPTH ? withoutWideFormats(clean) : '';
};
