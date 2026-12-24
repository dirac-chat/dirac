/**
 * What copying a selection of several messages puts on the clipboard: a plain
 * chat log, the sender and time once above their messages, one line for each
 * line of text; also what the text of one message is, as it shows. Left to itself the browser copies the page's layout: buttons,
 * reactions and an empty line for every nested box.
 *
 * Rows are the elements with `data-item-id`. In them `data-copy` marks the
 * sender's `name`, the `reply` quoted above a message, and what to `skip`;
 * `data-message-text` is what holds the text of a message.
 */

const ROW = '[data-item-id]';

/** What stands between two boxes, from the least to the most; the last leaves a line empty. */
const GAPS = ['', ' ', '\n', '\n\n'] as const;
type Gap = (typeof GAPS)[number];

/** Text put together from boxes: a break between two never doubles. */
class Lines {
  private text = '';

  private gap: Gap = '';

  /** What each line starts with: the marks of quotes, and room for those of lists. */
  private margin = '';

  /** What the next line starts with instead, once: with the mark of its item. */
  private lead: string | undefined;

  add(text: string) {
    if (!text) return;
    if (this.text) {
      const broken = /\n*$/.exec(this.text)?.[0].length ?? 0;
      if (this.gap.startsWith('\n')) this.text += this.gap.slice(broken);
      else if (!/\s$/.test(this.text)) this.text += this.gap;
    }
    this.gap = '';
    text.split('\n').forEach((line, index) => {
      if (index > 0) this.text += '\n';
      if (!line) return;
      if (!this.text || this.text.endsWith('\n')) {
        this.text += this.lead ?? this.margin;
        this.lead = undefined;
      }
      this.text += line;
    });
  }

  /** Lines of their own that start with a mark: each of them, or only the first. */
  marked(mark: string, each: boolean, addLines: () => void) {
    const { margin } = this;
    this.lead = (this.lead ?? margin) + mark;
    this.margin = margin + (each ? mark : ' '.repeat(mark.length));
    addLines();
    this.margin = margin;
    this.lead = undefined;
  }

  /** Text whose white space the page shows as single spaces. */
  addCollapsed(text: string) {
    const atStart = !this.text || this.gap !== '' || /\s$/.test(this.text);
    const collapsed = text.replace(/[ \t\r\n\f]+/g, ' ');
    this.add(atStart ? collapsed.replace(/^ /, '') : collapsed);
  }

  /** What comes next stands apart, in a new line or beside what was before. */
  break(gap: Gap) {
    if (GAPS.indexOf(gap) > GAPS.indexOf(this.gap)) this.gap = gap;
  }

  toString() {
    return this.text.replace(/[ \t]+$/gm, '').replace(/^\n+|\s+$/g, '');
  }
}

const selectedPart = (node: Text, range: Range): string =>
  node.data.slice(
    node === range.startContainer ? range.startOffset : 0,
    node === range.endContainer ? range.endOffset : undefined
  );

/** What stands before an item of a list, as in a list that is written. */
const itemMark = (item: HTMLElement): string => {
  const list = item.parentElement;
  if (!(list instanceof HTMLOListElement)) return '- ';
  const items = Array.from(list.children).filter(({ tagName }) => tagName === 'LI');
  return `${list.start + items.indexOf(item)}. `;
};

/** What a message shows with room above and below it, unless it is in a list. */
const SPACED = /^(?:P|H[1-6]|BLOCKQUOTE|PRE|TABLE|UL|OL)$/;

/** How the lines of one text are put: `spaced` keeps the room between its paragraphs. */
type Reading = { range: Range; lines: Lines; spaced: boolean };

function addNode(node: Node, reading: Reading, preserve: boolean) {
  const { range, lines, spaced } = reading;
  if (!range.intersectsNode(node)) return;
  if (node instanceof Text) {
    const text = selectedPart(node, range);
    if (preserve) lines.add(text);
    else lines.addCollapsed(text);
    return;
  }
  if (!(node instanceof HTMLElement) || node.dataset.copy) return;
  if (node instanceof HTMLBRElement) {
    lines.add('\n');
    return;
  }
  // A spoiler that is not open: that it is there, not what it says.
  const spoiler = 'mxSpoiler' in node.dataset && node.getAttribute('aria-label');
  if (spoiler) {
    lines.add(`[${spoiler}]`);
    return;
  }
  const { display, visibility, whiteSpace } = getComputedStyle(node);
  if (display === 'none' || visibility === 'hidden') return;
  if (node instanceof HTMLImageElement) {
    lines.add(node.alt);
    return;
  }
  // What a closed section holds is not shown.
  const closed = node instanceof HTMLDetailsElement && !node.open;
  const addChildren = () =>
    node.childNodes.forEach((child) => {
      if (closed && child.nodeName !== 'SUMMARY') return;
      addNode(child, reading, /^(pre|break-spaces)/.test(whiteSpace));
    });
  // The cells of a table stand in the columns they are in, also after an empty one.
  if (display === 'table-cell') {
    if (node.previousElementSibling) lines.add('\t');
    addChildren();
    return;
  }
  // Boxes laid out side by side are read as one line.
  const parent = node.parentElement && getComputedStyle(node.parentElement);
  const beside = !!parent?.display.includes('flex') && parent.flexDirection.startsWith('row');
  let apart: Gap = beside ? ' ' : '\n';
  if (spaced && SPACED.test(node.tagName) && !node.parentElement?.closest('li')) apart = '\n\n';
  const boxed = !display.startsWith('inline') && display !== 'contents';
  // One alone in its row, such as a custom emoji, has nothing beside it.
  if (boxed && (!beside || node.previousSibling)) lines.break(apart);
  // One whose start is not selected has no mark.
  const started = range.comparePoint(node, 0) >= 0;
  if (node.tagName === 'LI' && started) lines.marked(itemMark(node), false, addChildren);
  else if (node.tagName === 'BLOCKQUOTE') lines.marked('> ', true, addChildren);
  else addChildren();
  if (boxed && (!beside || node.nextSibling)) lines.break(apart);
}

const textOf = (
  nodes: Iterable<Node>,
  range: Range,
  { spaced = false, preserve = false } = {}
): string => {
  const lines = new Lines();
  Array.from(nodes).forEach((node) => addNode(node, { range, lines, spaced }, preserve));
  return lines.toString();
};

/** The text of a message in a row, as it shows; undefined when it shows none. */
export const shownTextOf = (itemId: string): string | undefined => {
  const rows = document.querySelectorAll(`[data-item-id="${CSS.escape(itemId)}"]`);
  const body = Array.from(rows, (row) =>
    // A row may hold those of other messages.
    Array.from(row.querySelectorAll('[data-message-text]')).find((one) => one.closest(ROW) === row)
  ).find((one) => one !== undefined);
  if (!body) return undefined;
  const range = document.createRange();
  range.selectNodeContents(body);
  // Who does something, in a message that says so, is not what was written.
  const written = Array.from(body.childNodes).filter(
    (node) => !(node instanceof HTMLElement && 'emoteName' in node.dataset)
  );
  const { whiteSpace } = getComputedStyle(body);
  return textOf(written, range, { spaced: true, preserve: whiteSpace.startsWith('pre') });
};

/**
 * The chat log of the messages in `range`; undefined when it holds no more
 * than text of one message, which the browser copies well by itself.
 */
export const chatLogOf = (range: Range): string | undefined => {
  let messages = 0;
  let named = false;
  const log: string[] = [];
  document.querySelectorAll<HTMLElement>(ROW).forEach((row) => {
    if (!range.intersectsNode(row) || row.parentElement?.closest(ROW)) return;
    const name = row.querySelector('[data-copy="name"]');
    const sender = name && range.intersectsNode(name) ? textOf(name.childNodes, range) : '';
    const reply = row.querySelector('[data-copy="reply"]');
    const quoted =
      reply && range.intersectsNode(reply)
        ? Array.from(reply.children, (part) => textOf([part], range)).filter(Boolean)
        : [];
    const text = textOf(row.childNodes, range);
    if (!sender && quoted.length === 0 && !text) return;
    messages += 1;
    if (sender) {
      named = true;
      log.push(`${sender} — ${row.querySelector('time')?.textContent ?? ''}`);
    }
    if (quoted.length > 0) log.push(`> ${quoted.join(': ')}`);
    if (text) log.push(text);
  });
  return messages > 1 || named ? log.join('\n') : undefined;
};

/** Listens for copies of messages. Returns what stops it. */
export const listenForChatLogCopies = (): (() => void) => {
  const handleCopy = (evt: ClipboardEvent) => {
    if (evt.defaultPrevented || !evt.clipboardData) return;
    const { target } = evt;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable || target.matches('input, textarea'))
    ) {
      return;
    }
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
    const log = chatLogOf(selection.getRangeAt(0));
    if (log === undefined) return;
    evt.clipboardData.setData('text/plain', log);
    evt.preventDefault();
  };
  document.addEventListener('copy', handleCopy);
  return () => document.removeEventListener('copy', handleCopy);
};
