/**
 * The notes of a release as its changelog writes them, for showing: titles,
 * lists and lines, with bold words, code and links to web pages. They come
 * with the update file and are text, never a page: whatever else is in them
 * is shown as it is written.
 */
export type NotePart = { text: string; bold?: boolean; code?: boolean; href?: string };
export type NoteBlock =
  | { kind: 'title' | 'line'; parts: NotePart[] }
  | { kind: 'list'; items: NotePart[][] };

/** Bold words, code, a link's words and address, or an address by itself. */
const PARTS =
  /\*\*([^*]+)\*\*|`([^`]+)`|\[([^\][]+)\]\((https?:\/\/[^\s()]+)\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;

const webAddress = (address: string): string | undefined => {
  try {
    const { protocol, href } = new URL(address);
    return protocol === 'https:' || protocol === 'http:' ? href : undefined;
  } catch {
    return undefined;
  }
};

export const noteParts = (line: string): NotePart[] => {
  const parts: NotePart[] = [];
  let from = 0;
  Array.from(line.matchAll(PARTS)).forEach((match) => {
    const [, bold, code, label, to, bare] = match;
    if (match.index > from) parts.push({ text: line.slice(from, match.index) });
    from = match.index + match[0].length;
    const href = webAddress(to ?? bare ?? '');
    if (bold) parts.push({ text: bold, bold: true });
    else if (code) parts.push({ text: code, code: true });
    else parts.push(href ? { text: label ?? bare, href } : { text: match[0] });
  });
  if (from < line.length) parts.push({ text: line.slice(from) });
  return parts;
};

export const noteBlocks = (notes: string): NoteBlock[] => {
  const blocks: NoteBlock[] = [];
  let ended = true;
  notes.split(/\r?\n/).forEach((written) => {
    const line = written.trim();
    const last = blocks[blocks.length - 1];
    const title = /^#{1,6}\s+(.+)$/.exec(line)?.[1];
    const item = /^[-*]\s+(.+)$/.exec(line)?.[1];
    if (!line) {
      ended = true;
      return;
    }
    if (title) blocks.push({ kind: 'title', parts: noteParts(title) });
    else if (item && last?.kind === 'list') last.items.push(noteParts(item));
    else if (item) blocks.push({ kind: 'list', items: [noteParts(item)] });
    // A line broken where it was long goes on with the one before.
    else if (!ended && last?.kind === 'line') last.parts.push({ text: ' ' }, ...noteParts(line));
    else if (!ended && last?.kind === 'list')
      last.items[last.items.length - 1].push({ text: ' ' }, ...noteParts(line));
    else blocks.push({ kind: 'line', parts: noteParts(line) });
    ended = !!title;
  });
  return blocks;
};
