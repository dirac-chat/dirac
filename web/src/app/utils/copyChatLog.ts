import { withoutEnd } from './common';

/**
 * What copying a selection of several messages puts on the clipboard: a plain
 * chat log, the sender and time once above their messages, one line for each
 * line of text. Left to itself the browser copies the page's layout: buttons,
 * reactions and an empty line for every nested box.
 *
 * Rows are the elements with `data-item-id`. In them `data-copy` marks the
 * sender's `name`, the `reply` quoted above a message, and what to `skip`.
 */

const ROW = '[data-item-id]';

/** Text put together from boxes: a break between two never doubles. */
class Lines {
  private text = '';

  private gap: '' | ' ' | '\n' = '';

  add(text: string) {
    if (!text) return;
    if (this.text && !(this.gap === '\n' && this.text.endsWith('\n'))) this.text += this.gap;
    this.gap = '';
    this.text += text;
  }

  /** Text whose white space the page shows as single spaces. */
  addCollapsed(text: string) {
    const atStart = !this.text || this.gap !== '' || /\s$/.test(this.text);
    const collapsed = text.replace(/[ \t\r\n\f]+/g, ' ');
    this.add(atStart ? collapsed.replace(/^ /, '') : collapsed);
  }

  /** What comes next stands apart, in a new line or beside what was before. */
  break(gap: ' ' | '\n') {
    if (this.gap !== '\n') this.gap = gap;
  }

  toString() {
    const lines = this.text.split('\n').map((line) => withoutEnd(line, ' \t'));
    return lines.join('\n').replace(/^\n+/, '').trimEnd();
  }
}

const selectedPart = (node: Text, range: Range): string =>
  node.data.slice(
    node === range.startContainer ? range.startOffset : 0,
    node === range.endContainer ? range.endOffset : undefined
  );

function addNode(node: Node, range: Range, lines: Lines, preserve: boolean) {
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
  // Boxes laid out side by side are read as one line.
  const parent = node.parentElement && getComputedStyle(node.parentElement);
  const beside = !!parent?.display.includes('flex') && parent.flexDirection.startsWith('row');
  const apart = beside ? ' ' : '\n';
  const boxed = !display.startsWith('inline') && display !== 'contents';
  if (boxed) lines.break(apart);
  node.childNodes.forEach((child) =>
    addNode(child, range, lines, /^(pre|break-spaces)/.test(whiteSpace))
  );
  if (boxed) lines.break(apart);
}

const textOf = (nodes: Iterable<Node>, range: Range): string => {
  const lines = new Lines();
  Array.from(nodes).forEach((node) => addNode(node, range, lines, false));
  return lines.toString();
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
