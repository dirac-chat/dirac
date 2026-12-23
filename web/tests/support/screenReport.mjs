// Writes the differences between two builds as one HTML file: for each what
// changed in words, both pictures, and where else it is the same.

import { decodePng, encodePng } from './png.mjs';
import { placesInWords } from './screenRun.mjs';

/** With more differences than this, the rest has words only. */
const MOST_PICTURES = 150;

const escape = (text) =>
  String(text).replace(
    /[&<>"]/g,
    (letter) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[letter])
  );

/** How many places of a difference are looked at for one that shows it. */
const LOOKS = 12;
/** How many places are listed at first; the rest folds out. */
const LISTED = 4;

/**
 * Whether two pictures differ in a box: an element can be behind another,
 * such as the room list of a phone behind the room.
 */
const showsIn = (before, after, box) => {
  const { width, height, channels } = before;
  if (width !== after.width || height !== after.height) return true;
  const [x, y, w, h] = box.map(Math.round);
  const [left, right] = [Math.max(0, x), Math.min(width, x + w)];
  for (let row = Math.max(0, y); row < Math.min(height, y + h); row += 1) {
    const [from, to] = [(row * width + left) * channels, (row * width + right) * channels];
    for (let at = from; at < to; at += 1) if (before.data[at] !== after.data[at]) return true;
  }
  return false;
};

/** The browser's fast PNGs are large: written again they are a fraction of it. */
const packed = ({ width, height, channels, data }) => {
  const color = [0, 0, 0];
  const small = encodePng(width, height, (x, y) => {
    const at = (y * width + x) * channels;
    color[0] = data[at];
    color[1] = data[at + 1];
    color[2] = data[at + 2];
    return color;
  });
  return { width, height, url: `data:image/png;base64,${small.toString('base64')}` };
};

const KINDS = {
  failed: 'Not reached',
  gone: 'Gone',
  new: 'New',
  text: 'Text',
  name: 'Name and role',
  style: 'Color and type',
  place: 'Position and size',
  drawn: 'Picture only',
};

const STYLE = `
  :root { color-scheme: light dark; --line: light-dark(#ccc, #444); --mark: #e0245e; }
  body { font: 15px/1.5 system-ui, sans-serif; margin: 0 auto; max-width: 1500px; padding: 24px; }
  h1 { font-size: 22px; } h2 { font-size: 16px; margin: 0 0 8px; overflow-wrap: anywhere; }
  article { border-top: 1px solid var(--line); padding: 20px 0; }
  .kind { border: 1px solid var(--line); border-radius: 4px; font-size: 12px; font-weight: 400;
    margin-right: 8px; padding: 1px 6px; }
  .pair { display: grid; gap: 16px; grid-template-columns: 1fr 1fr; }
  figure { margin: 0; min-width: 0; } figcaption { font-size: 13px; }
  .crop { background: none; border: 1px solid var(--line); cursor: zoom-in; display: block;
    max-width: 100%; overflow: hidden; padding: 0; position: relative; }
  .crop img { max-width: none; position: absolute; }
  .mark { outline: 2px solid var(--mark); outline-offset: 2px; pointer-events: none;
    position: absolute; }
  ul { margin: 8px 0 0; padding-left: 20px; } ul, details { font-size: 13px; }
  dialog { border: 0; max-height: 96vh; max-width: 98vw; padding: 12px; }
  dialog p { margin: 0 0 8px; } dialog img { cursor: pointer; display: block; }
`;

// The page's own script: crops the pictures, and shows them whole.
const SCRIPT = `
  const pictures = JSON.parse(document.getElementById('pictures').textContent);
  const whole = document.querySelector('dialog');
  let pair = []; let side = 0;
  const show = () => {
    whole.querySelector('img').src = pictures[pair[side]].url;
    whole.querySelector('b').textContent = side ? 'After' : 'Before';
  };
  document.querySelectorAll('.crop').forEach((crop) => {
    const picture = pictures[crop.dataset.picture];
    const [x, y, width, height] = JSON.parse(crop.dataset.area);
    const image = new Image();
    image.src = picture.url;
    image.alt = '';
    image.style.cssText = 'left:' + -x + 'px;top:' + -y + 'px';
    crop.style.width = width + 'px';
    crop.style.height = height + 'px';
    crop.prepend(image);
    crop.addEventListener('click', () => {
      const both = [...crop.closest('.pair').querySelectorAll('.crop')];
      pair = both.map((one) => one.dataset.picture);
      side = both.indexOf(crop);
      show();
      whole.showModal();
    });
  });
  whole.querySelector('img').addEventListener('click', () => {
    side = pair.length - 1 - side;
    show();
  });
`;

const MARGIN = 60;
/** The part of a picture that shows these boxes with what is around them. */
const areaAround = (boxes, { width, height }) => {
  const inside = boxes.filter(([x, y, w, h]) => x < width && y < height && x + w > 0 && y + h > 0);
  if (inside.length === 0) return [0, 0, Math.min(width, 700), Math.min(height, 450)];
  const fit = (from, to, least, most, size) => {
    const length = Math.min(size, most, Math.max(least, to - from + 2 * MARGIN));
    const start = to - from + 2 * MARGIN > most ? from - MARGIN : (from + to - length) / 2;
    return [Math.round(Math.max(0, Math.min(size - length, start))), Math.round(length)];
  };
  // The first element is what the words name; the rest is marked where it shows.
  const [first] = inside;
  const [x, w] = fit(first[0], first[0] + first[2], 420, 700, width);
  const [y, h] = fit(first[1], first[1] + first[3], 200, 450, height);
  return [x, y, w, h];
};

/** The whole report as the text of an HTML file. */
export const reportOf = ({ before, after, groups, problems, failures, summary }) => {
  const ids = new Map();
  const pictures = {};
  const idOf = (file) => {
    if (!ids.has(file)) {
      ids.set(file, `p${ids.size}`);
      pictures[ids.get(file)] = packed(decodePng(file));
    }
    return ids.get(file);
  };
  /** The place whose pictures show a difference best, and where in them. */
  const bestPlace = (kind, places) => {
    const pictured = places
      .filter((place) => place.before && place.after)
      .map((place) => ({
        ...place,
        // A picture that is there already is shown again rather than another
        // one; then the screen itself, at the largest width.
        order: [ids.has(place.before) ? 0 : 1, place.state === '' ? 0 : 1, 9999 - place.width],
      }))
      // Of what is alike the first one, in the order of the screens.
      .sort((one, other) => {
        const at = one.order.findIndex((value, index) => value !== other.order[index]);
        return at < 0 ? 0 : one.order[at] - other.order[at];
      });
    // Another name is not drawn: any picture shows as much of it.
    for (const place of kind === 'name' ? [] : pictured.slice(0, LOOKS)) {
      const [before, after] = [decodePng(place.before), decodePng(place.after)];
      const shown = place.boxes.find(
        (box) =>
          (box.before && showsIn(before, after, box.before)) ||
          (box.after && showsIn(before, after, box.after))
      );
      if (shown) return { place, box: shown };
    }
    const place = places.find((one) => one.before && one.after);
    return place && { place, box: place.boxes[0] };
  };
  const crop = (file, area, box) => {
    const mark =
      box &&
      `<span class="mark" style="left:${box[0] - area[0]}px;top:${box[1] - area[1]}px;` +
        `width:${box[2]}px;height:${box[3]}px"></span>`;
    const id = idOf(file);
    return (
      `<button class="crop" data-picture="${id}" data-area="${JSON.stringify(area)}" ` +
      `aria-label="Show the whole picture">${mark || ''}</button>`
    );
  };
  const articles = groups.map(({ kind, words, places }, index) => {
    const best = index < MOST_PICTURES ? bestPlace(kind, places) : undefined;
    const shown = best?.place;
    let pair = '';
    if (best) {
      const first = best.box;
      const size = pictures[idOf(shown.before)];
      const area = areaAround([first?.before ?? first?.after, first?.after].filter(Boolean), size);
      const where =
        `${shown.screen}${shown.state && `, ${shown.state}`}, ${shown.width} px, ${shown.theme}`;
      pair =
        `<div class="pair">` +
        `<figure>${crop(shown.before, area, first?.before)}` +
        `<figcaption>Before: ${escape(where)}</figcaption></figure>` +
        `<figure>${crop(shown.after, area, first?.after)}` +
        `<figcaption>After</figcaption></figure></div>`;
    }
    const lines = placesInWords(places).map((line) => `<li>${escape(line)}</li>`);
    const rest = lines.slice(LISTED);
    const others =
      rest.length > 0
        ? `<details><summary>${rest.length} more</summary><ul>${rest.join('')}</ul></details>`
        : '';
    return (
      `<article><h2><span class="kind">${KINDS[kind]}</span>${escape(shown?.words ?? words)}</h2>` +
      `${pair}<ul>${lines.slice(0, LISTED).join('')}</ul>${others}</article>`
    );
  });
  const notes = [
    ...failures.map((text) => `Reached in neither build, so not compared: ${text}`),
    ...problems,
  ].map((text) => `<li>${escape(text)}</li>`);
  const noted = notes.length > 0 ? `<h2>Notes</h2><ul>${notes.join('')}</ul>` : '';
  const more =
    groups.length > MOST_PICTURES ? `<p>Only the first ${MOST_PICTURES} have pictures.</p>` : '';
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Screen comparison</title>
<style>${STYLE}</style></head><body>
<h1>${groups.length === 0 ? 'No differences' : `${groups.length} differences`}</h1>
<p>Before: ${escape(before)}<br>After: ${escape(after)}<br>${escape(summary)}</p>
${noted}
${more}${articles.join('\n')}
<dialog><p><b></b> (press the picture for the other one, Escape to close)</p><img alt=""></dialog>
<script type="application/json" id="pictures">${JSON.stringify(pictures)}</script>
<script>${SCRIPT}</script>
</body></html>
`;
};
