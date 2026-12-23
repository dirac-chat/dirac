import sanitizeHtml, { Transformer } from 'sanitize-html';

const MAX_TAG_NESTING = 100;

const permittedHtmlTags = [
  'font',
  'del',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'p',
  'a',
  'ul',
  'ol',
  'sup',
  'sub',
  'li',
  'b',
  'i',
  'u',
  'strong',
  'em',
  'strike',
  's',
  'code',
  'hr',
  'br',
  'div',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'caption',
  'pre',
  'span',
  'img',
  'details',
  'summary',
];

const urlSchemes = ['https', 'http', 'ftp', 'mailto', 'magnet'];

const permittedTagToAttributes = {
  font: ['style', 'data-mx-bg-color', 'data-mx-color', 'color'],
  span: [
    'style',
    'data-mx-bg-color',
    'data-mx-color',
    'data-mx-spoiler',
    'data-mx-maths',
    'data-mx-pill',
    'data-mx-ping',
    'data-md',
  ],
  div: ['data-mx-maths'],
  blockquote: ['data-md'],
  h1: ['data-md'],
  h2: ['data-md'],
  h3: ['data-md'],
  h4: ['data-md'],
  h5: ['data-md'],
  h6: ['data-md'],
  pre: ['data-md', 'class'],
  ol: ['start', 'type', 'data-md'],
  ul: ['data-md'],
  a: ['name', 'target', 'href', 'rel', 'data-md'],
  img: ['width', 'height', 'alt', 'title', 'src', 'data-mx-emoticon'],
  code: ['class', 'data-md', 'data-label'],
  strong: ['data-md'],
  i: ['data-md'],
  em: ['data-md'],
  u: ['data-md'],
  s: ['data-md'],
  del: ['data-md'],
};

const transformFontTag: Transformer = (tagName, attribs) => ({
  tagName,
  attribs: {
    ...attribs,
    style: `background-color: ${attribs['data-mx-bg-color']}; color: ${attribs['data-mx-color']}`,
  },
});

const transformSpanTag: Transformer = (tagName, attribs) => ({
  tagName,
  attribs: {
    ...attribs,
    style: `background-color: ${attribs['data-mx-bg-color']}; color: ${attribs['data-mx-color']}`,
  },
});

/**
 * The attributes of a link to an address on the web or the like. An address
 * without a scheme would lead into the app itself; which schemes are taken
 * is for `allowedSchemes`.
 */
const linkAttributes = (href: string | undefined): Record<string, string> => ({
  ...(href && /^[a-z][a-z0-9+.-]*:/i.test(href.trim()) ? { href } : {}),
  rel: 'noreferrer noopener',
  target: '_blank',
});

const transformATag: Transformer = (tagName, { href, ...attribs }) => ({
  tagName,
  attribs: { ...attribs, ...linkAttributes(href) },
});

const transformImgTag: Transformer = (tagName, attribs) => {
  const { src } = attribs;
  // Without an address there is no picture, only what it says instead.
  if (!src) return { tagName: 'span', attribs: {}, text: attribs.alt ?? '' };
  if (src.startsWith('mxc://') === false) {
    return {
      tagName: 'a',
      attribs: linkAttributes(src),
      text: attribs.alt || src,
    };
  }
  return {
    tagName,
    attribs: {
      ...attribs,
    },
  };
};

/** The permitted tags that a browser opens again by itself, in every block after them. */
const FORMATTING = 'a|b|code|em|font|i|s|strike|strong|u';
const TAG = new RegExp(`<(/?)(?:(${FORMATTING})(?![a-z0-9]))?`, 'g');
const FORMATTING_TAG = new RegExp(`</?(?:${FORMATTING})(?![a-z0-9])[^>]*>`, 'g');

/** The most elements a browser may have to open again for one message. */
const MAX_REOPENED = 30_000;

/**
 * Cleaned HTML, without its formatting where a browser would make far more
 * elements of it than it has tags. In cleaned HTML every tag is closed, in
 * order, so that what is open at each tag can be counted.
 */
const withBoundedFormatting = (html: string): string => {
  let open = 0;
  let reopened = 0;
  Array.from(html.matchAll(TAG)).forEach(([, closes, formatting]) => {
    reopened += open;
    if (formatting) open += closes ? -1 : 1;
  });
  return reopened > MAX_REOPENED ? html.replace(FORMATTING_TAG, '') : html;
};

/** How many elements within each other `sanitize-html` reads; it drops all that follows. */
const MOST_NESTED = 1000;

/** Cleaned HTML, or nothing when it could not be read to its end. */
const clean = (customHtml: string): string => {
  let nested = 0;
  let deepest = 0;
  const cleaned = sanitizeHtml(customHtml, {
    onOpenTag: () => {
      nested += 1;
      deepest = Math.max(deepest, nested);
    },
    onCloseTag: () => {
      nested -= 1;
    },
    allowedTags: permittedHtmlTags,
    allowedAttributes: permittedTagToAttributes,
    disallowedTagsMode: 'discard',
    allowedSchemes: urlSchemes,
    allowedSchemesByTag: {
      a: urlSchemes,
    },
    allowedSchemesAppliedToAttributes: ['href'],
    allowProtocolRelative: false,
    allowedClasses: {
      code: ['language-*'],
    },
    allowedStyles: {
      '*': {
        color: [/^#(?:[0-9a-fA-F]{3}){1,2}$/],
        'background-color': [/^#(?:[0-9a-fA-F]{3}){1,2}$/],
      },
    },
    transformTags: {
      font: transformFontTag,
      span: transformSpanTag,
      a: transformATag,
      img: transformImgTag,
    },
    nonTextTags: ['style', 'script', 'textarea', 'option', 'noscript', 'mx-reply'],
    nestingLimit: MAX_TAG_NESTING,
  });
  return deepest < MOST_NESTED ? cleaned : '';
};

/**
 * HTML from others as it may be shown. Empty when nothing of it can be, or
 * not all: the message's plain text then says what it says.
 */
export const sanitizeCustomHtml = (customHtml: string): string =>
  withBoundedFormatting(clean(customHtml));

export const sanitizeText = (body: string) => {
  const tagsToReplace: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  };
  return body.replace(/[&<>'"]/g, (tag) => tagsToReplace[tag] || tag);
};
