import { CodeBlock } from '../../styles/CustomHtml.css';
import { Editor } from '../../components/editor/Editor.css';
import { Row as FindRow } from '../../components/find-room-bar/FindRoomBar.css';
import { Attachment } from '../../components/message/attachment/Attachment.css';
import { SidebarAvatar, SidebarItem } from '../../components/sidebar/Sidebar.css';
import { UrlPreview } from '../../components/url-preview/UrlPreview.css';
import { SlotInner } from '../../pages/client/sidebar/AccountRail.css';
import { Box, isSolid } from './panels';

/** What snow comes to lie on. */
export type Kind = 'composer' | 'card' | 'line' | 'tile' | 'header';

type Rule = {
  selector: string;
  kind: Kind;
  /** The edges the found element stands for, usually its own. */
  edges?: (element: Element) => (Element | null)[];
  /** What the snow is drawn in, so that it moves with its edge; none: the panel. */
  host?: (element: Element) => Element | null;
};

/** The first class of a style is its own. */
const own = (classes: string) => `.${classes.split(' ')[0]}`;
const ROW = '[data-item-id]';
const row = (element: Element) => element.closest(ROW);

const RULES: Rule[] = [
  { selector: `[data-testid="room-composer"] ${own(Editor)}`, kind: 'composer' },
  { selector: `${ROW} ${own(Attachment.classNames.base)}`, kind: 'card', host: row },
  { selector: `${ROW} ${own(UrlPreview)}`, kind: 'card', host: row },
  { selector: `${ROW} ${own(CodeBlock)}`, kind: 'card', host: row },
  {
    // The lines at both sides of a day's name.
    selector: '[data-testid="day-divider"]',
    kind: 'line',
    edges: (name) => {
      const badge = name.parentElement;
      return [badge?.previousElementSibling ?? null, badge?.nextElementSibling ?? null];
    },
    host: (name) => name.parentElement?.parentElement?.parentElement ?? null,
  },
  {
    selector: `[data-testid="rail-scroll"] ${own(SidebarAvatar.classNames.base)}`,
    kind: 'tile',
    // A space's place slides shut and cuts off what stands out of it.
    host: (tile) =>
      tile.closest(own(SlotInner))?.parentElement ?? tile.closest(own(SidebarItem.classNames.base)),
  },
  // What stands under a list's or a page's name.
  { selector: `#root header, ${own(FindRow)}`, kind: 'header' },
];
const ALL = RULES.map(({ selector }) => selector).join(', ');

type Lies = {
  /** How high, at most. */
  most: number;
  /** How much of what falls on it stays. */
  catches: number;
  /** How far it reaches behind the edge. */
  sunk: number;
  /** How high it lies between its hills, as a share of `most`. */
  bare: number;
};

export const KINDS: Record<Kind, Lies> = {
  composer: { most: 22, catches: 1, sunk: 2, bare: 0.42 },
  card: { most: 11.5, catches: 0.95, sunk: 2, bare: 0.22 },
  line: { most: 7, catches: 0.5, sunk: 0.5, bare: -0.35 },
  tile: { most: 9, catches: 0.95, sunk: 2, bare: 0.8 },
  header: { most: 7.5, catches: 0.12, sunk: 0, bare: -0.5 },
};

/** The radius of a box's upper corners in pixels. */
const cornerOf = ({ borderTopLeftRadius }: CSSStyleDeclaration, width: number, height: number) => {
  const radius = parseFloat(borderTopLeftRadius) || 0;
  const share = borderTopLeftRadius.startsWith(`${radius}%`);
  return Math.min(share ? (radius / 100) * width : radius, width / 2, height / 2);
};

export type Edge = {
  key: string;
  kind: Kind;
  element: HTMLElement;
  host?: HTMLElement;
  /** Where it is in the window: snow lies on `top`, from `left` to `right`. */
  left: number;
  right: number;
  top: number;
  corner: number;
};

/**
 * The edges in this part of the window that snow can lie on, found and
 * measured in one go.
 */
export const findEdges = (root: ParentNode, view: Box): Edge[] => {
  const counts = new Map<string, number>();
  const found: Edge[] = [];
  root.querySelectorAll(ALL).forEach((element) => {
    const rule = RULES.find(({ selector }) => element.matches(selector));
    if (!rule) return;
    const { kind } = rule;
    const host = rule.host?.(element);
    if (rule.host && !(host instanceof HTMLElement)) return;
    if (kind === 'tile' && element.closest('[data-shown="false"], [data-collapsed="true"] ~ *'))
      return;
    (rule.edges?.(element) ?? [element]).forEach((edge) => {
      if (!(edge instanceof HTMLElement)) return;
      const { left, right, top, bottom, width, height } = edge.getBoundingClientRect();
      const at = kind === 'header' ? bottom - 1 : top;
      if (width < 30 || height < 0.5 || at < view.top || at > view.bottom) return;
      if (right <= view.left || left >= view.right) return;
      const style = kind === 'line' ? undefined : getComputedStyle(edge);
      if (kind === 'header' && (!style || parseFloat(style.borderBottomWidth) < 0.5)) return;
      const name =
        host?.getAttribute('data-item-id') ??
        edge.closest('[data-id]')?.getAttribute('data-id') ??
        edge.closest('[data-account]')?.getAttribute('data-account') ??
        '';
      const before = counts.get(kind + name) ?? 0;
      counts.set(kind + name, before + 1);
      found.push({
        key: `${kind}:${name}:${before}`,
        kind,
        element: edge,
        host: kind === 'header' ? edge : (host as HTMLElement | undefined),
        left,
        right,
        top: at,
        corner: style && kind !== 'header' ? cornerOf(style, width, height) : 0,
      });
    });
  });
  return found;
};

/** Cards are at least this large. */
const CARD = { width: 90, height: 30 };
/** How deep a page is looked into for its cards, and how many of its parts at most. */
const DEEP = 14;
const PARTS = 400;

/**
 * The cards, fields and buttons of a page that is no room: whatever stands on
 * it with a color of its own.
 */
export const findCards = (page: Element, view: Box): Edge[] => {
  const found: Edge[] = [];
  const bottoms: Box[] = [];
  let parts = 0;
  const visit = (parent: Element, depth: number) => {
    Array.from(parent.children).forEach((element) => {
      parts += 1;
      if (parts > PARTS) return;
      if (!(element instanceof HTMLElement) || element.hasAttribute('data-snow')) return;
      const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
      if (bottom <= view.top || top >= view.bottom) return;
      if (width < CARD.width || height < CARD.height) return;
      const style = getComputedStyle(element);
      const corner = cornerOf(style, width, height);
      if (corner > 0 && isSolid(style.backgroundColor)) {
        bottoms.push({ left, top, right, bottom });
        const key = `card:${page.childElementCount}:${found.length}`;
        found.push({ key, kind: 'card', element, left, right, top, corner });
      } else if (depth < DEEP) visit(element, depth + 1);
    });
  };
  visit(page, 0);
  // Of cards that stand close under each other only the upper one is open to the sky.
  return found.filter(
    ({ left, right, top }) =>
      !bottoms.some(
        (other) =>
          other.bottom <= top + 1 &&
          other.bottom > top - 9 &&
          other.left < right - 8 &&
          other.right > left + 8
      )
  );
};

/** The size of the fields the window is divided into to tell where words stand. */
const FIELD = 8;
const clamp = (value: number, most: number) => Math.min(most, Math.max(0, value));

/** How far around words flakes begin to fade: they are gone before they come to a letter. */
const AROUND = { x: 12, above: 18, below: 8 };

/** Where words stand in what scrolls together, as coarse fields of the window. */
export class Words {
  readonly boxes: Box[] = [];

  private readonly fields: Uint8Array;

  private readonly columns: number;

  private readonly rows: number;

  private readonly view: Box;

  constructor(view: Box) {
    this.view = view;
    this.columns = Math.ceil((view.right - view.left) / FIELD) + 1;
    this.rows = Math.ceil((view.bottom - view.top) / FIELD) + 1;
    this.fields = new Uint8Array(this.columns * this.rows);
  }

  add(box: Box) {
    this.boxes.push(box);
    const { view, columns, rows } = this;
    const across = (x: number) => clamp(Math.floor((x - view.left) / FIELD), columns - 1);
    const down = (y: number) => clamp(Math.floor((y - view.top) / FIELD), rows - 1);
    const from = across(box.left - AROUND.x);
    const to = across(box.right + AROUND.x);
    const last = down(box.bottom + AROUND.below);
    for (let line = down(box.top - AROUND.above); line <= last; line += 1) {
      this.fields.fill(1, line * columns + from, line * columns + to + 1);
    }
  }

  /** Where words stand close over an edge, along the edge, and how much room they leave. */
  over({ left, right, top }: Pick<Edge, 'left' | 'right' | 'top'>, within: number) {
    return this.boxes
      .filter(
        (box) => box.right > left && box.left < right && box.top < top && box.bottom > top - within
      )
      .map((box) => ({
        from: Math.round(box.left - left) - 3,
        to: Math.round(box.right - left) + 3,
        room: Math.max(1.2, Math.round(top - box.bottom + 1)),
      }));
  }

  /** Whether words are at this place, or right beside it. */
  at(x: number, y: number): boolean {
    const column = Math.floor((x - this.view.left) / FIELD);
    const line = Math.floor((y - this.view.top) / FIELD);
    if (column < 0 || line < 0 || column >= this.columns || line >= this.rows) return false;
    return this.fields[line * this.columns + column] === 1;
  }
}

/** What is no line of words, or is read by its own: what one writes in has a color of its own. */
const NO_WORDS = `[inert], [data-snow], [data-editable-name], ${own(Attachment.classNames.base)}`;

const moved = ({ left, top, right, bottom }: Box, x: number, y: number): Box => ({
  left: left + x,
  top: top + y,
  right: right + x,
  bottom: bottom + y,
});

const read = new WeakMap<Element, { width: number; height: number; boxes: Box[] }>();

/** Where words stand in a message, from its corner: where they were, if it is as large as it was. */
const inMessage = (message: Element, { width, height }: DOMRect, find: () => Box[]): Box[] => {
  const known = read.get(message);
  if (known?.width === width && known.height === height) return known.boxes;
  const boxes = find();
  read.set(message, { width, height, boxes });
  return boxes;
};

/**
 * Adds the lines of words in `part`, and the signs beside them, to `words`,
 * as far as the window shows them; not those in `apart`, which scroll there.
 */
export const readWords = (part: Element, view: Box, words: Words, apart?: Set<Element>) => {
  const range = document.createRange();
  const near = ({ top, bottom }: Box) => bottom > view.top && top < view.bottom;
  const visit = (parent: Element, add: (box: Box) => void) => {
    parent.childNodes.forEach((node) => {
      if (!(node instanceof Element)) {
        if (!node.nodeValue?.trim()) return;
        range.selectNodeContents(node);
        Array.from(range.getClientRects()).forEach(add);
      } else if (node.localName === 'svg' && !node.hasAttribute('data-snow')) {
        add(node.getBoundingClientRect());
      } else if (apart?.has(node) || node.matches(NO_WORDS)) {
        // It has none, or is read by itself.
      } else if (node.hasAttribute('data-item-id')) {
        const box = node.getBoundingClientRect();
        if (!near(box)) return;
        inMessage(node, box, () => {
          const boxes: Box[] = [];
          visit(node, (one) => boxes.push(moved(one, -box.left, -box.top)));
          return boxes;
        }).forEach((one) => add(moved(one, box.left, box.top)));
      } else visit(node, add);
    });
  };
  visit(part, (box) => {
    if (box.right - box.left > 2 && near(box)) words.add(box);
  });
};
