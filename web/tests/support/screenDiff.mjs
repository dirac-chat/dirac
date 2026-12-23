// Says in words what differs between two shots of a screen (`takeScreen` in
// `screenShots.mjs`): first by their lists of elements, then by the pictures,
// for what no element tells.
//
// Only elements that paint something, or that assistive technology is told
// about, are compared, in the order of the page: a wrapper more or less makes
// no difference, what stands in it does.

import { decodePng } from './png.mjs';
import { STYLES } from './screenShots.mjs';

/** What moves by less than half a pixel is drawn in the same place. */
const HALF_PIXEL = 0.49;

const TEXT_STYLES = [
  'color',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'font-feature-settings',
  'font-variation-settings',
  'line-height',
  'letter-spacing',
  'text-align',
  'text-decoration-line',
  'text-transform',
  'text-overflow',
  'white-space-collapse',
];
const SIDES = ['top', 'right', 'bottom', 'left'];
const at = Object.fromEntries(STYLES.map((name, index) => [name, index]));

/** Roles that say nothing of an element. */
const SILENT_ROLES = new Set([
  '',
  'none',
  'generic',
  'presentation',
  'StaticText',
  'InlineTextBox',
  'LineBreak',
]);
const WRITTEN_TAGS = new Set(['input', 'textarea', 'select']);
const DRAWN_TAGS = new Set(['img', 'svg', 'canvas', 'video', 'audio', ...WRITTEN_TAGS]);
/** Parts of a drawing: the drawing has their place, they have the colors. */
const SHAPES = new Set(['path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse', 'g']);

const clear = (color) => color === 'transparent' || /^rgba\(.*, 0\)$/.test(color);

/** The styles that show on an element, by name; what does not is left out. */
const shownStyles = (element) => {
  const value = (name) => element.styles[at[name]];
  const shown = {};
  const keep = (...names) =>
    names.forEach((name) => {
      shown[name] = value(name);
    });
  if (element.tag === 'text' || WRITTEN_TAGS.has(element.tag)) keep(...TEXT_STYLES);
  if (element.tag === 'text') return { shown, paints: true };
  if (SHAPES.has(element.tag)) {
    keep('fill', 'stroke');
    return { shown, paints: true };
  }
  let paints = DRAWN_TAGS.has(element.tag);
  const has = (condition, ...names) => {
    if (!condition) return;
    keep(...names);
    paints = true;
  };
  has(!clear(value('background-color')), 'background-color');
  has(value('background-image') !== 'none', 'background-image');
  has(value('box-shadow') !== 'none', 'box-shadow');
  has(
    value('outline-style') !== 'none' && value('outline-width') !== '0px',
    'outline-color',
    'outline-style',
    'outline-width'
  );
  SIDES.forEach((side) =>
    has(
      value(`border-${side}-width`) !== '0px' && !clear(value(`border-${side}-color`)),
      `border-${side}-color`,
      `border-${side}-width`
    )
  );
  if (paints) keep('border-top-left-radius', 'border-bottom-right-radius');
  return { shown, paints };
};

/** The elements that are compared, in the page's order. */
export const visibleItems = (elements) => {
  // What an element does to everything in it.
  const opacity = [];
  const filter = [];
  const within = [];
  const items = [];
  elements.forEach((element, index) => {
    const { parent } = element;
    const own = Number(element.styles[at.opacity]);
    // A text has the opacity of its element in its styles, which counts there.
    opacity[index] = (opacity[parent] ?? 1) * (element.tag === 'text' ? 1 : own);
    const filtered = element.tag === 'text' ? 'none' : element.styles[at.filter];
    filter[index] = [filter[parent], filtered === 'none' ? '' : filtered].filter(Boolean).join(' ');
    within[index] = within[parent];
    if (!element.seen) return;
    const role = SILENT_ROLES.has(element.role) ? '' : element.role;
    const { shown, paints } = shownStyles(element);
    if (element.tag === 'text' && element.text.trim() === '') return;
    if (!paints && !role) return;
    const [, , width, height] = element.box;
    if ((width === 0 || height === 0) && !role && !SHAPES.has(element.tag)) return;
    if (opacity[index] < 0.995) shown.opacity = opacity[index].toFixed(2);
    if (filter[index]) shown.filter = filter[index];
    if (role) shown.cursor = element.styles[at.cursor];
    const item = {
      tag: element.tag,
      id: element.id,
      text: element.text,
      role,
      name: element.tag === 'text' ? '' : element.name,
      description: element.description,
      states: element.states,
      box: element.box,
      lines: element.lines,
      styles: shown,
      within: within[index],
    };
    within[index] = item;
    items.push(item);
  });
  return items;
};

const short = (text) => (text.length > 60 ? `${text.slice(0, 57).trimEnd()}…` : text);
/** What an element is called in the report. */
export const labelOf = (item) => {
  if (item.tag === 'text') return `text “${short(item.text.trim())}”`;
  const what = item.role || item.tag;
  if (item.name) return `${what} “${short(item.name)}”`;
  if (item.id) return `${what} (${item.id})`;
  return what;
};
const placeOf = (item) => {
  let around = item.within;
  while (around && !around.name && !around.id) around = around.within;
  return item.tag !== 'text' && !item.name && around ? ` in ${labelOf(around)}` : '';
};
const fullLabel = (item) => `${labelOf(item)}${placeOf(item)}`;

/** The longest common subsequence of two lists of keys, as pairs of indexes. */
const align = (before, after) => {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    start += 1;
  }
  let [endBefore, endAfter] = [before.length, after.length];
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore -= 1;
    endAfter -= 1;
  }
  const pairs = [];
  for (let index = 0; index < start; index += 1) pairs.push([index, index]);
  const rows = endBefore - start;
  const columns = endAfter - start;
  if (rows > 0 && columns > 0 && rows * columns < 40_000_000) {
    const table = new Uint16Array((rows + 1) * (columns + 1));
    for (let row = rows - 1; row >= 0; row -= 1) {
      for (let column = columns - 1; column >= 0; column -= 1) {
        const here = row * (columns + 1) + column;
        table[here] =
          before[start + row] === after[start + column]
            ? table[here + columns + 2] + 1
            : Math.max(table[here + columns + 1], table[here + 1]);
      }
    }
    let [row, column] = [0, 0];
    while (row < rows && column < columns) {
      const here = row * (columns + 1) + column;
      if (before[start + row] === after[start + column]) {
        pairs.push([start + row, start + column]);
        row += 1;
        column += 1;
      } else if (table[here + columns + 1] >= table[here + 1]) row += 1;
      else column += 1;
    }
  }
  for (let index = 0; endBefore + index < before.length; index += 1) {
    pairs.push([endBefore + index, endAfter + index]);
  }
  return pairs;
};

/** Which element of one list is which of the other: by all it says, then by its kind. */
const match = (before, after) => {
  const pairs = [];
  const alone = { before: [], after: [] };
  const keys = [
    (item) => [item.tag, item.id, item.role, item.name, item.text].join('\n'),
    (item) => [item.tag, item.id, item.role].join('\n'),
    (item) => item.tag,
  ];
  const go = (some, others, level) => {
    if (some.length === 0 || others.length === 0 || level === keys.length) {
      alone.before.push(...some);
      alone.after.push(...others);
      return;
    }
    let [fromSome, fromOthers] = [0, 0];
    align(some.map(keys[level]), others.map(keys[level])).forEach(([one, other]) => {
      go(some.slice(fromSome, one), others.slice(fromOthers, other), level + 1);
      pairs.push([some[one], others[other]]);
      [fromSome, fromOthers] = [one + 1, other + 1];
    });
    go(some.slice(fromSome), others.slice(fromOthers), level + 1);
  };
  go(before, after, 0);
  return { pairs, alone };
};

/** How far a box moved to the right and down, and how much wider and taller it is. */
const changeOf = (before, after) =>
  before.map((value, index) => {
    const by = after[index] - value;
    return Math.abs(by) < HALF_PIXEL ? 0 : Number(by.toFixed(1));
  });

/** Where elements went, and how their size changed, in words. */
const movedBy = (changes) => {
  const pixels = (index) => {
    const amounts = changes.map((change) => Math.abs(change[index]));
    const [least, most] = [Math.min(...amounts), Math.max(...amounts)];
    return least === most ? `${least} px` : `${least} to ${most} px`;
  };
  const [[x, y, width, height]] = changes;
  const words = [];
  if (x) words.push(`${pixels(0)} to the ${x > 0 ? 'right' : 'left'}`);
  if (y) words.push(`${pixels(1)} ${y > 0 ? 'down' : 'up'}`);
  const moved = words.length > 0 ? [`moved ${words.join(' and ')}`] : [];
  if (width) moved.push(`${pixels(2)} ${width > 0 ? 'wider' : 'narrower'}`);
  if (height) moved.push(`${pixels(3)} ${height > 0 ? 'taller' : 'shorter'}`);
  return moved.join(', ');
};

const said = (value) => (value ? `“${short(value)}”` : 'nothing');
const styleWords = (value) => value ?? 'none';

/** The differences between two lists of elements. */
export const compareElements = (beforeElements, afterElements) => {
  const before = visibleItems(beforeElements);
  const after = visibleItems(afterElements);
  const { pairs, alone } = match(before, after);
  /** What is said once for all elements it is true of, by its key. */
  const found = new Map();
  const add = (kind, key, words, one, other) => {
    const id = `${kind}\n${key}`;
    if (!found.has(id)) found.set(id, { kind, key, words, elements: [], boxes: [] });
    const difference = found.get(id);
    difference.elements.push(one ?? other);
    difference.boxes.push({ before: one?.box, after: other?.box });
    return difference;
  };

  const changedNames = new Set();
  pairs.forEach(([one, other]) => {
    const change = changeOf(one.box, other.box);
    if (change.some(Boolean)) {
      // Each row of a list pushes the next ones on: they went the same way,
      // each a little farther, and that is told once.
      const [x, y, ...size] = change;
      const difference = add('place', [Math.sign(x), Math.sign(y), ...size].join(), '', one, other);
      difference.changes = [...(difference.changes ?? []), change];
      difference.words = movedBy(difference.changes);
    }
    new Set([...Object.keys(one.styles), ...Object.keys(other.styles)]).forEach((name) => {
      const [from, to] = [one.styles[name], other.styles[name]];
      if (from === to) return;
      const words = `${name}: ${styleWords(from)} → ${styleWords(to)}`;
      add('style', words, words, one, other);
    });
    ['role', 'name', 'description', 'states'].forEach((what) => {
      if (one[what] === other[what]) return;
      const words = `${what}: ${said(one[what])} → ${said(other[what])}`;
      if (what === 'name') changedNames.add(`${one.name}\n${other.name}`);
      add('name', words, words, one, other);
    });
  });
  pairs.forEach(([one, other]) => {
    if (one.text === other.text) return;
    // A control is called what its text says: that is told once.
    if (changedNames.has(`${one.text}\n${other.text}`)) return;
    const words = `text: ${said(one.text)} → ${said(other.text)}`;
    add('text', words, words, one, other);
  });
  const topmost = (items) => {
    const all = new Set(items);
    const above = (item) => {
      let around = item.within;
      while (around && !all.has(around)) around = around.within;
      return around;
    };
    return items.filter((item) => !above(item));
  };
  topmost(alone.before).forEach((item) => add('gone', fullLabel(item), 'is gone', item));
  topmost(alone.after).forEach((item) => add('new', fullLabel(item), 'is new', undefined, item));

  return {
    items: { before, after },
    differences: Array.from(found.values(), ({ kind, key, words, elements, boxes }) => {
      const [first] = elements;
      const more = elements.length - 1;
      return {
        kind,
        // The same change on other screens has the same key. A style is often
        // one of many elements, whichever comes first on a screen.
        key: `${kind}\n${key}${kind === 'style' ? '' : `\n${fullLabel(first)}`}`,
        words: `${fullLabel(first)}${
          more > 0 ? ` and ${more} more element${more > 1 ? 's' : ''}` : ''
        }: ${words}`,
        boxes,
      };
    }),
  };
};

const CELL = 8;
/**
 * The browser does not always blend the edge of a corner or an icon to the
 * same shade: up to so many pixels of a cell may differ by so many of 255
 * steps. A surface that differs by one step has more of them, and an icon in
 * another color says so in its styles.
 */
const FAINT = 8;
const MOST_FAINT = 16;
/** How far the mean of a cell of letters may differ before they count as others. */
const LETTERS_DIFFER = 40;
/**
 * How far the ink of a whole line may differ, of what it has: thin letters
 * have little. Another weight or font says so in the styles.
 */
const INK_DIFFERS = 0.25;

const lightnessAt = (picture, x, y) => {
  const start = (y * picture.width + x) * picture.channels;
  const { data } = picture;
  return (data[start] * 2 + data[start + 1] * 5 + data[start + 2]) / 8;
};

/**
 * Whether two pictures show the same letters in the same place in a box,
 * however their edges are drawn: the line has as much ink, each part of it is
 * as dark, and no shift by a pixel fits better.
 */
const sameLetters = (before, after, [left, top, right, bottom]) => {
  // Less than a line's own background is not known; its lightest or darkest
  // corner is as good.
  const paper = lightnessAt(before, left, top);
  let [ink, otherInk] = [0, 0];
  const cells = new Map();
  const off = [0, 0, 0, 0, 0];
  const shifts = [
    [0, 0],
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      const one = lightnessAt(before, x, y);
      const other = lightnessAt(after, x, y);
      ink += Math.abs(one - paper);
      otherInk += Math.abs(other - paper);
      const cell = ((y - top) >> 3) * 4096 + ((x - left) >> 3);
      const sums = cells.get(cell) ?? [0, 0];
      sums[0] += one - other;
      sums[1] += 1;
      cells.set(cell, sums);
      shifts.forEach(([dx, dy], index) => {
        const [fromX, fromY] = [x + dx, y + dy];
        const inside = fromX >= left && fromX < right && fromY >= top && fromY < bottom;
        off[index] += Math.abs((inside ? lightnessAt(before, fromX, fromY) : paper) - other);
      });
    }
  }
  if (Math.abs(ink - otherInk) > INK_DIFFERS * Math.max(ink, otherInk, 1)) return false;
  const [unmoved, ...moved] = off;
  if (Math.min(...moved) < unmoved * 0.6) return false;
  return Array.from(cells.values()).every(
    ([sum, count]) => Math.abs(sum) / Math.max(count, CELL * CELL * 0.75) < LETTERS_DIFFER
  );
};

/** Whether a part of a picture touches the box of an element, or comes that near to it. */
const overlaps = (part, box, margin) => {
  const [left, top, right, bottom] = part;
  const [x, y, width, height] = box;
  return (
    x - margin < right &&
    x + width + margin > left &&
    y - margin < bottom &&
    y + height + margin > top
  );
};

/**
 * The parts of two pictures that differ, as boxes `[left, top, right,
 * bottom]`. Letters may be drawn a little differently in `letters`, the boxes
 * of the text both have in the same place.
 */
export const comparePictures = (beforeFile, afterFile, letters = []) => {
  if (beforeFile.equals(afterFile)) return [];
  const before = decodePng(beforeFile);
  const after = decodePng(afterFile);
  const { width, height, channels } = before;
  if (width !== after.width || height !== after.height || channels !== after.channels) {
    return [[0, 0, Math.max(width, after.width), Math.max(height, after.height)]];
  }
  const columns = Math.ceil(width / CELL);
  const differs = new Set();
  /** How many pixels differ in a cell, all by less than an eye sees. */
  const faintIn = new Map();
  /** Of the pixels that differ in these boxes, which ones count is known. */
  const same = letters
    .map(([x, y, w, h]) => [
      Math.max(0, Math.floor(x) - 1),
      // Some letters reach beyond their line.
      Math.max(0, Math.floor(y) - 3),
      Math.min(width, Math.ceil(x + w) + 1),
      Math.min(height, Math.ceil(y + h) + 3),
    ])
    .filter(([left, top, right, bottom]) => right > left && bottom > top)
    .map((box) => ({ box, same: undefined }));
  const rowsOf = new Map();
  same.forEach((line) => {
    for (let y = line.box[1]; y < line.box[3]; y += 1) {
      if (!rowsOf.has(y)) rowsOf.set(y, []);
      rowsOf.get(y).push(line);
    }
  });
  const stride = width * channels;
  for (let y = 0; y < height; y += 1) {
    const start = y * stride;
    const one = Buffer.from(before.data.buffer, start, stride);
    const other = Buffer.from(after.data.buffer, start, stride);
    if (!one.equals(other)) {
      for (let x = 0; x < width; x += 1) {
        const pixel = x * channels;
        let most = 0;
        for (let channel = 0; channel < channels; channel += 1) {
          most = Math.max(most, Math.abs(one[pixel + channel] - other[pixel + channel]));
        }
        const cell = (y >> 3) * columns + (x >> 3);
        if (most > 0 && !differs.has(cell)) {
          // Lines stand so near to one another that a pixel can be of two.
          const written = rowsOf.get(y)?.some((line) => {
            if (x < line.box[0] || x >= line.box[2]) return false;
            line.same ??= sameLetters(before, after, line.box);
            return line.same;
          });
          if (!written) {
            const faint = (faintIn.get(cell) ?? 0) + 1;
            faintIn.set(cell, faint);
            if (most > FAINT || faint > MOST_FAINT) differs.add(cell);
          }
        }
      }
    }
  }
  // Cells beside one another are one part.
  const parts = [];
  while (differs.size > 0) {
    const [first] = differs;
    const open = [first];
    differs.delete(first);
    let [left, top, right, bottom] = [columns, height, 0, 0];
    while (open.length > 0) {
      const cell = open.pop();
      const [row, column] = [Math.floor(cell / columns), cell % columns];
      left = Math.min(left, column);
      right = Math.max(right, column + 1);
      top = Math.min(top, row);
      bottom = Math.max(bottom, row + 1);
      for (let down = -2; down <= 2; down += 1) {
        for (let along = -2; along <= 2; along += 1) {
          const next = (row + down) * columns + column + along;
          if (column + along >= 0 && column + along < columns && differs.delete(next)) {
            open.push(next);
          }
        }
      }
    }
    parts.push([
      left * CELL,
      top * CELL,
      Math.min(width, right * CELL),
      Math.min(height, bottom * CELL),
    ]);
  }
  return parts;
};

/** Everything that differs between two shots of the same state of a screen. */
export const compareShots = (before, after) => {
  if (before.failed || after.failed) {
    if (before.failed && after.failed) return [];
    const words = before.failed
      ? `can be reached only after the change (before: ${before.failed})`
      : `cannot be reached any more: ${after.failed}`;
    return [{ kind: 'failed', key: `failed\n${words}`, words, boxes: [] }];
  }
  if (
    before.picture.equals(after.picture) &&
    JSON.stringify(before.elements) === JSON.stringify(after.elements)
  ) {
    return [];
  }
  const { items, differences } = compareElements(before.elements, after.elements);
  // The same text in the same place, line by line, may be drawn differently.
  // Of what is written in a field the browser gives no lines: its box counts.
  const linesOf = (item) =>
    (WRITTEN_TAGS.has(item.tag) ? [item.box] : item.lines).map((line) => ({
      line,
      key: [item.text, item.states, ...line.map(Math.round)].join('\n'),
    }));
  const placed = new Set(items.before.flatMap(linesOf).map(({ key }) => key));
  const letters = items.after
    .flatMap(linesOf)
    .filter(({ key }) => placed.has(key))
    .map(({ line }) => line);
  // A name is not drawn: it explains nothing the pictures show.
  const told = differences
    .filter(({ kind }) => kind !== 'name')
    .flatMap(({ boxes }) => boxes.flatMap((box) => [box.before, box.after]).filter(Boolean));
  comparePictures(before.picture, after.picture, letters)
    // A shadow or an outline reaches beyond the element that has it.
    .filter((part) => !told.some((box) => overlaps(part, box, 24)))
    .forEach((part) => {
      const [left, top, right, bottom] = part;
      const box = [left, top, right - left, bottom - top];
      // What comes later in the page lies above, or deeper within.
      const around = items.after.findLast(
        (item) => (item.name || item.text || item.id || item.role) && overlaps(part, item.box, 0)
      );
      const where = around ? `at ${fullLabel(around)}` : 'on the page';
      const words = `is drawn differently ${where}, though no element says so`;
      differences.push({
        kind: 'drawn',
        key: `drawn\n${words}`,
        words: `${words} (${box[2]}×${box[3]} px)`,
        boxes: [{ before: box, after: box }],
      });
    });
  return differences;
};
