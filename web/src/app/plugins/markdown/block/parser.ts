import { unescapeMarkdownBlockSequences } from '../utils';

type ParseInline = (text: string) => string;

const HEADING = /^(#{1,6}) (.*\S.*)$/;
/** The first group is the sign, number or letter without its dot. */
const LIST_ITEM = /^([-*](?= )|(?:\d{1,3}|[A-Za-z])(?=\. ))\.? (.*\S.*)$/;
const CODE_BEGIN = /^```([^\s`]*)\s*$/;
const CODE_END = /^```\s*$/;

/** The kind of list a marker makes: another kind begins another list. */
const listKind = (marker: string): string => {
  if (/^\d/.test(marker)) return '1';
  if (/^[a-z]$/.test(marker)) return 'a';
  return /^[A-Z]$/.test(marker) ? 'A' : marker;
};

const listTag = (marker: string): string => {
  const kind = listKind(marker);
  if (kind === '1') return `<ol data-md="${marker}" start="${Number(marker)}">`;
  if (kind !== 'a' && kind !== 'A') return `<ul data-md="${marker}">`;
  if (/^i$/i.test(marker)) return `<ol data-md="${marker}" type="${marker}">`;
  const place = marker.charCodeAt(0) - kind.charCodeAt(0) + 1;
  return `<ol data-md="${marker}"${place > 1 ? ` start="${place}"` : ''} type="${kind}">`;
};

/** The attributes for the word after the three backticks: a language, or a file and so its language. */
const codeAttributes = (word: string): string => {
  if (!word) return '';
  const ending = word.slice(word.lastIndexOf('.') + 1);
  if (!word.includes('.') || !ending) return ` class="language-${word}"`;
  return ` class="language-${ending}" data-label="${word}"`;
};

/**
 * The blocks of a text in Markdown as HTML, and its other lines with breaks
 * between them. The text is itself HTML: its signs are escaped, but for a `>`
 * at the start of a line.
 */
export const parseBlockMD = (text: string, parseInline: ParseInline): string => {
  if (!text) return '';
  const lines = text.split('\n');
  // For each line the next one that ends code.
  const codeEnds: (number | undefined)[] = [];
  lines.reduceRight<number | undefined>((next, line, index) => {
    codeEnds[index] = next;
    return CODE_END.test(line) ? index : next;
  }, undefined);

  const parts: string[] = [];
  let at = 0;
  /** The lines from here on that `read` takes, as what it makes of them. */
  const takeLines = (read: (line: string) => string | undefined): string[] => {
    const taken: string[] = [];
    for (; at < lines.length; at += 1) {
      const part = read(lines[at]);
      if (part === undefined) break;
      taken.push(part);
    }
    return taken;
  };

  while (at < lines.length) {
    const line = lines[at];
    const [, hashes, title] = HEADING.exec(line) ?? [];
    const [, marker] = LIST_ITEM.exec(line) ?? [];
    const word = CODE_BEGIN.exec(line)?.[1];
    const codeEnd = codeEnds[at];
    if (hashes) {
      parts.push(
        `<h${hashes.length} data-md="${hashes}">${parseInline(title)}</h${hashes.length}>`
      );
      at += 1;
    } else if (line.startsWith('>')) {
      const quoted = takeLines((one) =>
        one.startsWith('>') ? `${parseInline(one.replace(/^> ?/, ''))}<br/>` : undefined
      );
      parts.push(`<blockquote data-md="&gt;">${quoted.join('')}</blockquote>`);
    } else if (marker) {
      const kind = listKind(marker);
      const items = takeLines((one) => {
        const [, other, words] = LIST_ITEM.exec(one) ?? [];
        return other && listKind(other) === kind
          ? `<li><p>${parseInline(words)}</p></li>`
          : undefined;
      });
      parts.push(`${listTag(marker)}${items.join('')}</${/^[-*]$/.test(kind) ? 'ul' : 'ol'}>`);
    } else if (word !== undefined && codeEnd !== undefined && codeEnd > at + 1) {
      const code = lines.slice(at + 1, codeEnd).join('\n');
      parts.push(`<pre data-md="\`\`\`"><code${codeAttributes(word)}>${code}\n</code></pre>`);
      at = codeEnd + 1;
    } else {
      // A backslash before what would begin a block makes it text.
      parts.push(unescapeMarkdownBlockSequences(line, parseInline));
      at += 1;
      if (at < lines.length) parts.push('<br/>');
    }
  }
  return parts.join('');
};
