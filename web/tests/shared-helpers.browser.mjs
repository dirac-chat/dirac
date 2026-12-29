// Run with a local Vite server: SHARED_HELPERS_TEST_URL=http://127.0.0.1:8082 node tests/shared-helpers.browser.mjs
//
// Each check has a page of its own. They all run, and the suite names every
// one that failed. SHARED_HELPERS_ONLY runs those whose name contains it.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const browser = await openHarnessBrowser(process.env.SHARED_HELPERS_TEST_BROWSER ?? 'msedge');
const base = process.env.SHARED_HELPERS_TEST_URL ?? 'http://127.0.0.1:8082';
const only = process.env.SHARED_HELPERS_ONLY;
const graphic = await readFile(new URL('./fixtures/pack-media/graphic.png', import.meta.url));
const video = (/** @type {string} */ name) =>
  readFile(new URL(`./fixtures/video/${name}.webm`, import.meta.url));
/** Recorded by Chromium's `MediaRecorder` from a canvas and an oscillator. */
const VIDEOS = {
  red: await video('red'),
  nothing: await video('nothing'),
  sound: await video('sound'),
};
/** Another origin, as the apps' host is to the page that shows its files. */
const OTHER = 'https://files.example.org';

/** @typedef {import('playwright-core').Page} Page */
/** @type {{ name: string, run: (page: Page) => Promise<void> }[]} */
const checks = [];
/**
 * @param {string} name
 * @param {(page: Page) => Promise<void>} run
 */
const check = (name, run) => checks.push({ name, run });
/**
 * @param {Page} page
 * @param {string} html
 */
const stage = (page, html) =>
  page.evaluate((content) => window.sharedHelperTests.stage(content), html);

// Events, focus and what lies over the page

check('the element an event passed is found by its selector, the nearest first', async (page) => {
  await stage(
    page,
    '<div class="row" id="outer"><div class="row" id="inner"><button id="b"><i>x</i></button></div></div>'
  );
  const found = await page.evaluate(() => {
    const { targetFromEvent } = window.sharedHelperTests.dom;
    return new Promise((resolve) => {
      window.addEventListener('click', (evt) =>
        resolve(
          ['.row', '#outer', 'button', 'i', '.none'].map(
            (selector) => targetFromEvent(evt, selector)?.id
          )
        )
      );
      document.querySelector('i')?.click();
    });
  });
  assert.deepEqual(found, ['inner', 'outer', 'b', '', undefined]);
});

check('the focus is in a field: inputs, text areas and editors, and nothing else', async (page) => {
  await stage(
    page,
    `<input id="input"><textarea id="area"></textarea><div id="editor" contenteditable="true">x</div>
     <div id="role-input" role="input" tabindex="0"></div>
     <div id="role-area" role="textarea" tabindex="0"></div>
     <input id="box" type="checkbox"><button id="button">b</button><div id="plain" tabindex="0"></div>`
  );
  const editable = (/** @type {string} */ id) =>
    page.evaluate((name) => {
      document.getElementById(name)?.focus();
      return window.sharedHelperTests.dom.editableActiveElement();
    }, id);
  assert.equal(
    await page.evaluate(() => window.sharedHelperTests.dom.editableActiveElement()),
    false
  );
  for (const id of ['input', 'area', 'editor', 'role-input', 'role-area', 'box']) {
    assert.equal(await editable(id), true, id);
  }
  assert.equal(await editable('button'), false);
  assert.equal(await editable('plain'), false);
});

check('a dialog, a menu or an open sheet lies over the page, a tooltip does not', async (page) => {
  const over = (/** @type {string} */ portal, /** @type {string} */ sheet = '') =>
    page.evaluate(
      ([inPortal, onStage]) => {
        const container = document.getElementById('portalContainer');
        if (container) container.innerHTML = inPortal;
        window.sharedHelperTests.stage(onStage);
        return window.sharedHelperTests.dom.overlayOpen();
      },
      [portal, sheet]
    );
  const tooltip = '<div role="tooltip">Close</div>';
  assert.equal(await over(''), false);
  assert.equal(await over('<div><div role="dialog"></div></div>'), true);
  assert.equal(await over('<div></div>'), true);
  assert.equal(await over(tooltip), false);
  assert.equal(await over(`<div>${tooltip}</div>`), false);
  assert.equal(await over(`<div>${tooltip}</div><div>menu</div>`), true);
  assert.equal(await over(`<div>${tooltip}<div>menu</div></div>`), true);
  assert.equal(await over('', '<div data-vaul-drawer data-state="open"></div>'), true);
  assert.equal(await over('', '<div data-vaul-drawer data-state="closed"></div>'), false);
  await page.evaluate(() => {
    window.sharedHelperTests.stage('');
    document.getElementById('portalContainer')?.remove();
  });
  assert.equal(await page.evaluate(() => window.sharedHelperTests.dom.overlayOpen()), false);
});

// Scrolling

/** A list 100 px high, 30 px down the page, of parts at given heights. */
const list = (/** @type {number[]} */ ...heights) =>
  `<div style="height:30px"></div>
   <div id="list" style="height:100px;width:200px;overflow-y:scroll">
     ${heights.map((height, i) => `<div id="part${i}" style="height:${height}px"></div>`).join('')}
   </div>`;

check('a part of a list is in view: any of it, all of it, or it cannot be', async (page) => {
  await stage(page, list(50, 50, 50, 300, 100, 99));
  const at = (/** @type {number} */ scrollTop) =>
    page.evaluate((top) => {
      const { isIntersectingScrollView, isInScrollView, canFitInScrollView } =
        window.sharedHelperTests.dom;
      const scroll = /** @type {HTMLElement} */ (document.getElementById('list'));
      scroll.scrollTop = top;
      const parts = Array.from(scroll.children, (child) => /** @type {HTMLElement} */ (child));
      const names = (/** @type {(a: HTMLElement, b: HTMLElement) => boolean} */ is) =>
        parts.flatMap((part, i) => (is(scroll, part) ? [i] : []));
      return {
        some: names(isIntersectingScrollView),
        whole: names(isInScrollView),
        fits: names(canFitInScrollView),
      };
    }, scrollTop);
  // One that only touches the edge is not in view.
  assert.deepEqual(await at(0), { some: [0, 1], whole: [0, 1], fits: [0, 1, 2, 5] });
  // Cut at the top and at the bottom.
  assert.deepEqual(await at(25), { some: [0, 1, 2], whole: [1], fits: [0, 1, 2, 5] });
  assert.deepEqual(await at(50), { some: [1, 2], whole: [1, 2], fits: [0, 1, 2, 5] });
  // Larger than the view, over both its edges.
  assert.deepEqual(await at(200), { some: [3], whole: [], fits: [0, 1, 2, 5] });
  // As high as the view: it can be whole in view, but does not count as fitting.
  assert.deepEqual(await at(450), { some: [4], whole: [4], fits: [0, 1, 2, 5] });
});

check('the measures of a list are whole pixels, and say whether it scrolls', async (page) => {
  await stage(page, list(50.4, 60.3));
  const measures = () =>
    page.evaluate(() => {
      const scroll = /** @type {HTMLElement} */ (document.getElementById('list'));
      scroll.scrollTop = 7;
      return window.sharedHelperTests.dom.getScrollInfo(scroll);
    });
  assert.deepEqual(await measures(), {
    offsetTop: 30,
    top: 7,
    height: 111,
    viewHeight: 100,
    scrollable: true,
  });
  await stage(page, list(50, 50));
  assert.deepEqual(await measures(), {
    offsetTop: 30,
    top: 0,
    height: 100,
    viewHeight: 100,
    scrollable: false,
  });
});

check('a list is scrolled to its bottom, at once or smoothly', async (page) => {
  await stage(page, list(1000));
  const tops = await page.evaluate(async () => {
    const { scrollToBottom } = window.sharedHelperTests.dom;
    const scroll = /** @type {HTMLElement} */ (document.getElementById('list'));
    const seen = [];
    scrollToBottom(scroll);
    seen.push(scroll.scrollTop);
    scroll.scrollTop = 0;
    scrollToBottom(scroll, 'instant');
    seen.push(scroll.scrollTop);
    scroll.scrollTop = 0;
    scrollToBottom(scroll, 'smooth');
    seen.push(scroll.scrollTop);
    return seen;
  });
  assert.deepEqual(tops, [900, 900, 0]);
  await page.waitForFunction(() => document.getElementById('list')?.scrollTop === 900);
});

// Files

const upload = (/** @type {string} */ name, /** @type {string} */ text) => ({
  name,
  mimeType: 'text/plain',
  buffer: Buffer.from(text),
});

check('the file picker gives the one file, or all of them in their order', async (page) => {
  /**
   * @param {string} accept
   * @param {boolean | undefined} multiple
   * @param {ReturnType<typeof upload>[]} files
   */
  const pick = async (accept, multiple, files) => {
    const opened = page.waitForEvent('filechooser');
    const picked = page.evaluate(
      async ([types, many]) => {
        const result = await window.sharedHelperTests.dom.selectFile(
          /** @type {string} */ (types),
          /** @type {boolean | undefined} */ (many)
        );
        const inList = Array.isArray(result);
        const all = /** @type {File[]} */ (inList ? result : [result]);
        const texts = await Promise.all(all.map(async (f) => `${f.name}: ${await f.text()}`));
        return { inList, texts };
      },
      [accept, multiple]
    );
    const chooser = await opened;
    const asked = {
      accept: await chooser.element().getAttribute('accept'),
      many: chooser.isMultiple(),
    };
    await chooser.setFiles(files);
    return { ...asked, ...(await picked) };
  };
  const [b, a] = [upload('b.txt', 'second'), upload('a.txt', 'first')];
  assert.deepEqual(await pick('text/plain,.json', undefined, [b]), {
    accept: 'text/plain,.json',
    many: false,
    inList: false,
    texts: ['b.txt: second'],
  });
  assert.deepEqual(await pick('', true, [b, a]), {
    accept: null,
    many: true,
    inList: true,
    texts: ['b.txt: second', 'a.txt: first'],
  });
  // One file of a picker for several is in a list too.
  assert.deepEqual((await pick('*', true, [a])).inList, true);
});

check('files dropped or pasted come in their order, and text alone is no file', async (page) => {
  const names = await page.evaluate(() => {
    const { getDataTransferFiles } = window.sharedHelperTests.dom;
    const files = new DataTransfer();
    files.setData('text/plain', 'words');
    const none = getDataTransferFiles(files);
    files.items.add(new File(['1'], 'b.png'));
    files.items.add(new File(['2'], 'a.png'));
    const some = getDataTransferFiles(files);
    return { none, isList: Array.isArray(some), names: some?.map((file) => file.name) };
  });
  assert.deepEqual(names, { none: undefined, isList: true, names: ['b.png', 'a.png'] });
});

// Pictures and videos

/**
 * Serves `body` from another origin: at /open to any page, at /closed to none.
 *
 * @param {Page} page
 * @param {string} contentType
 * @param {Buffer} body
 */
const serve = (page, contentType, body) =>
  page.route(`${OTHER}/**`, (route) =>
    route.fulfill({
      contentType,
      body,
      headers: {
        'Access-Control-Allow-Origin': route.request().url().includes('/open')
          ? '*'
          : 'https://elsewhere.example.org',
      },
    })
  );

check('a picture is given once loaded, also from another origin, to draw', async (page) => {
  await serve(page, 'image/png', graphic);
  const seen = await page.evaluate(async (other) => {
    const { loadImageElement, getThumbnail } = window.sharedHelperTests.dom;
    const png = await (await fetch(`${other}/open`)).blob();
    const own = URL.createObjectURL(png);
    const look = async (/** @type {string} */ url) => {
      const img = await loadImageElement(url);
      const thumbnail = await getThumbnail(img, 8, 6);
      return {
        loaded: img.complete && img.naturalWidth > 0,
        crossOrigin: img.crossOrigin,
        drawn: !!thumbnail && thumbnail.size > 0,
      };
    };
    const refused = (/** @type {string} */ url) =>
      loadImageElement(url).then(
        () => false,
        () => true
      );
    const pixel = document.createElement('canvas').toDataURL();
    return {
      own: await look(own),
      data: await look(pixel),
      other: await look(`${other}/open`),
      closed: await refused(`${other}/closed`),
      broken: await refused(URL.createObjectURL(new Blob(['no picture']))),
    };
  }, OTHER);
  const good = { loaded: true, drawn: true };
  assert.deepEqual(seen, {
    own: { ...good, crossOrigin: null },
    data: { ...good, crossOrigin: null },
    other: { ...good, crossOrigin: 'anonymous' },
    closed: true,
    broken: true,
  });
});

check('a video is given at its first frame, still and silent, to draw', async (page) => {
  await serve(page, 'video/webm', VIDEOS.red);
  const seen = await page.evaluate(async (other) => {
    const { loadVideoElement, getThumbnail } = window.sharedHelperTests.dom;
    const look = async (/** @type {string} */ url) => {
      const video = await loadVideoElement(url);
      const isRed = async () => {
        const thumbnail = await getThumbnail(video, 32, 24, 'image/png');
        const drawn = thumbnail && (await createImageBitmap(thumbnail));
        const context = document.createElement('canvas').getContext('2d');
        if (drawn) context?.drawImage(drawn, 0, 0);
        const [red = 0, green = 255] = context?.getImageData(16, 12, 1, 1).data ?? [];
        return red > 200 && green < 60;
      };
      // Chromium can take a moment more until the frame can be drawn.
      let red = await isRed();
      for (let i = 0; i < 40 && !red; i += 1) {
        await new Promise((resolve) => {
          setTimeout(resolve, 50);
        });
        red = await isRed();
      }
      return {
        size: [video.videoWidth, video.videoHeight],
        paused: video.paused,
        muted: video.muted,
        inline: video.playsInline,
        crossOrigin: video.crossOrigin,
        inPage: video.isConnected,
        red,
      };
    };
    const refused = (/** @type {string} */ url) =>
      loadVideoElement(url).then(
        () => false,
        () => true
      );
    const blob = await (await fetch(`${other}/open`)).blob();
    return {
      own: await look(URL.createObjectURL(blob)),
      other: await look(`${other}/open`),
      closed: await refused(`${other}/closed`),
      broken: await refused(URL.createObjectURL(new Blob(['no video'], { type: 'video/webm' }))),
    };
  }, OTHER);
  const good = {
    size: [64, 48],
    paused: true,
    muted: true,
    inline: true,
    inPage: false,
    red: true,
  };
  assert.deepEqual(seen, {
    own: { ...good, crossOrigin: null },
    other: { ...good, crossOrigin: 'anonymous' },
    closed: true,
    broken: true,
  });
});

check(
  'the still of a video waits until the video draws, and is made at once then',
  async (page) => {
    await serve(page, 'video/webm', VIDEOS.red);
    const seen = await page.evaluate(async (other) => {
      const { videoStill } = window.sharedHelperTests;
      const url = URL.createObjectURL(await (await fetch(`${other}/open`)).blob());
      const { drawImage } = CanvasRenderingContext2D.prototype;
      let blankUntil = 0;
      // Nor is a frame reported before it can be drawn.
      const { requestVideoFrameCallback } = HTMLVideoElement.prototype;
      HTMLVideoElement.prototype.requestVideoFrameCallback = function report(told) {
        return Reflect.apply(requestVideoFrameCallback, this, [
          (/** @type {any[]} */ ...given) =>
            setTimeout(() => Reflect.apply(told, this, given), blankUntil - performance.now()),
        ]);
      };
      /** @type {any} */ (CanvasRenderingContext2D.prototype).drawImage = function draw(
        /** @type {any} */ source,
        /** @type {any[]} */ ...rest
      ) {
        // As Android does for a moment: the data is there, and nothing is drawn.
        if (source instanceof HTMLVideoElement && performance.now() < blankUntil) return;
        /** @type {any} */ (drawImage).call(this, source, ...rest);
      };
      const look = async (/** @type {number} */ blankMs) => {
        const from = performance.now();
        blankUntil = from + blankMs;
        const still = await videoStill(url);
        const took = performance.now() - from;
        const context = document.createElement('canvas').getContext('2d');
        context?.drawImage(await createImageBitmap(still), 0, 0);
        const [red = 0, green = 255] = context?.getImageData(16, 12, 1, 1).data ?? [];
        return {
          red: red > 200 && green < 60,
          took,
          left: document.querySelectorAll('video').length,
        };
      };
      return { late: await look(1500), ready: await look(0) };
    }, OTHER);
    assert.equal(seen.late.red, true, 'a frame that came late');
    assert.equal(seen.ready.red, true, 'a frame that was there');
    assert.ok(seen.late.took >= 1500 && seen.late.took < 3500, `late: ${seen.late.took} ms`);
    assert.ok(seen.ready.took < 2000, `ready: ${seen.ready.took} ms`);
    assert.deepEqual([seen.late.left, seen.ready.left], [0, 0], 'videos left in the page');
    console.log(
      `stills: late ${Math.round(seen.late.took)} ms, ready ${Math.round(seen.ready.took)} ms`
    );
  }
);

check('a thumbnail has the size and type asked for, JPEG unless told', async (page) => {
  const made = await page.evaluate(async () => {
    const { loadImageElement, getThumbnail } = window.sharedHelperTests.dom;
    const canvas = document.createElement('canvas');
    canvas.width = 100;
    canvas.height = 100;
    const context = canvas.getContext('2d');
    if (context) {
      context.fillStyle = 'rgb(0, 0, 255)';
      context.fillRect(50, 0, 50, 100);
    }
    const img = await loadImageElement(canvas.toDataURL());
    const png = await getThumbnail(img, 40, 20, 'image/png');
    const jpeg = await getThumbnail(img, 40, 20);
    const none = await getThumbnail(img, 0, 0);
    const bitmap = png && (await createImageBitmap(png));
    const drawn = document.createElement('canvas').getContext('2d');
    if (bitmap) drawn?.drawImage(bitmap, 0, 0);
    // The whole picture is in it: empty on the left, blue on the right.
    const alpha = (/** @type {number} */ x) => drawn?.getImageData(x, 10, 1, 1).data[3];
    return {
      types: [png?.type, jpeg?.type],
      size: [bitmap?.width, bitmap?.height],
      alpha: [alpha(5), alpha(35)],
      none,
    };
  });
  assert.deepEqual(made, {
    types: ['image/png', 'image/jpeg'],
    size: [40, 20],
    alpha: [0, 255],
    none: undefined,
  });
});

// The clipboard

/**
 * Notes what the page puts on the clipboard, and by which way; `refuse` names
 * the ways that are refused, `without` what the browser does not have.
 *
 * @param {Page} page
 * @param {{ refuse?: string[], without?: string[] }} [how]
 */
const clipboard = (page, { refuse = [], without = [] } = {}) =>
  page.evaluate(
    ([refused, missing]) => {
      /** @type {string[]} */
      const copied = [];
      window.copied = copied;
      window.clipboardAsked = [];
      const take = (/** @type {string} */ way, /** @type {string} */ text) => {
        if (refused.includes(way)) throw new DOMException('refused', 'NotAllowedError');
        copied.push(`${way}: ${text}`);
      };
      const clip = {
        writeText: async (/** @type {string} */ text) => {
          window.clipboardAsked.push('text');
          take('text', text);
        },
        write: async (/** @type {ClipboardItem[]} */ [item]) => {
          window.clipboardAsked.push('item');
          if (refused.includes('item')) throw new DOMException('refused', 'NotAllowedError');
          take('item', await (await item.getType('text/plain')).text());
        },
      };
      Object.defineProperty(navigator, 'clipboard', {
        value: missing.includes('clipboard') ? undefined : clip,
      });
      if (missing.includes('item')) Reflect.deleteProperty(window, 'ClipboardItem');
      document.execCommand = (command) => {
        window.clipboardAsked.push('command');
        if (refused.includes('throw')) throw new Error('not supported');
        if (refused.includes('command') || command.toLowerCase() !== 'copy') return false;
        const field = /** @type {HTMLInputElement} */ (document.activeElement);
        const { selectionStart, selectionEnd } = field;
        take('command', field.value.slice(selectionStart ?? 0, selectionEnd ?? 0));
        return true;
      };
    },
    [refuse, without]
  );

/** @param {Page} page */
const taken = (page) =>
  page.evaluate(() => ({
    copied: /** @type {string[]} */ (window.copied),
    asked: /** @type {string[]} */ (window.clipboardAsked),
    left: document.querySelectorAll('body > input, body > textarea').length,
  }));

for (const name of /** @type {const} */ (['copyToClipboard', 'copyText'])) {
  const copy = (/** @type {Page} */ page) =>
    page.evaluate((how) => window.sharedHelperTests.dom[how]('key one'), name);

  check(`${name} says whether the text got to the clipboard`, async (page) => {
    await clipboard(page);
    assert.equal(await copy(page), true);
    assert.deepEqual(await taken(page), { copied: ['text: key one'], asked: ['text'], left: 0 });
  });

  check(`${name} takes the older way where the first is refused or missing`, async (page) => {
    await clipboard(page, { refuse: ['text'] });
    assert.equal(await copy(page), true);
    assert.deepEqual(await taken(page), {
      copied: ['command: key one'],
      asked: ['text', 'command'],
      left: 0,
    });
  });

  check(`${name} works in a page that is given no clipboard`, async (page) => {
    await clipboard(page, { without: ['clipboard'] });
    assert.equal(await copy(page), true);
    assert.deepEqual(await taken(page), {
      copied: ['command: key one'],
      asked: ['command'],
      left: 0,
    });
  });

  check(`${name} never rejects: refused both ways, it says so`, async (page) => {
    await clipboard(page, { refuse: ['text', 'command'] });
    assert.equal(await copy(page), false);
    assert.deepEqual(await taken(page), { copied: [], asked: ['text', 'command'], left: 0 });
  });

  check(`${name} says so too where the older way throws`, async (page) => {
    await clipboard(page, { refuse: ['throw'], without: ['clipboard'] });
    assert.equal(await copy(page), false);
    assert.equal((await taken(page)).left, 0);
  });
}

/** @type {Promise<unknown>} */
let clipboardFree = Promise.resolve();
/**
 * Runs `use` once no other check uses the browser's clipboard: all pages have
 * the same one.
 *
 * @template T
 * @param {() => Promise<T>} use
 */
const withClipboard = (use) => {
  const turn = clipboardFree.then(use);
  clipboardFree = turn.catch(() => undefined);
  return turn;
};

/**
 * What is on the browser's own clipboard, by pasting it into a page beside
 * this one: only Chromium lets a test read it. A `text` is put there first.
 *
 * @param {Page} page
 * @param {string} [text]
 */
const clipboardByHand = async (page, text) => {
  const beside = await page.context().newPage();
  await beside.setContent('<textarea></textarea>');
  const field = beside.locator('textarea');
  if (text !== undefined) {
    await field.fill(text);
    await field.press('ControlOrMeta+a');
    await field.press('ControlOrMeta+c');
    await field.fill('');
  }
  await field.press('ControlOrMeta+v');
  const pasted = await field.inputValue();
  await beside.close();
  return pasted;
};

check('the older way of copying copies, in a page without a clipboard', async (page) => {
  await stage(page, '<button id="copy">Copy</button><button id="link">Link</button>');
  await page.evaluate(() => {
    window.done = [];
    Object.defineProperty(navigator, 'clipboard', { value: undefined });
    const { copyText, copyToClipboard } = window.sharedHelperTests.dom;
    document.getElementById('copy')?.addEventListener('click', async () => {
      window.done.push(await copyText('from copyText'));
    });
    document.getElementById('link')?.addEventListener('click', async () => {
      window.done.push(await copyToClipboard('from copyToClipboard'));
    });
  });
  await withClipboard(async () => {
    await page.click('#copy');
    await page.waitForFunction(() => window.done.length === 1);
    assert.equal(await clipboardByHand(page), 'from copyText');
    await page.click('#link');
    await page.waitForFunction(() => window.done.length === 2);
    assert.equal(await clipboardByHand(page), 'from copyToClipboard');
  });
  assert.deepEqual(await page.evaluate(() => window.done), [true, true]);
});

/**
 * Copies a text that comes later: what was asked of the clipboard before it
 * came, and the answer.
 *
 * @param {Page} page
 * @param {string | null} text null for a text that cannot be had
 */
const copyLate = (page, text) =>
  page.evaluate(async (late) => {
    /** @type {string[]} */
    const lost = [];
    window.addEventListener('unhandledrejection', (evt) => lost.push(String(evt.reason)));
    /** @type {(text: string) => void} */
    let resolve = () => {};
    /** @type {(reason: Error) => void} */
    let reject = () => {};
    /** @type {Promise<string>} */
    const promise = new Promise((come, fail) => {
      resolve = come;
      reject = fail;
    });
    const answer = window.sharedHelperTests.dom.copyToClipboardWhenReady(promise);
    const before = [...window.clipboardAsked];
    await new Promise((wait) => {
      setTimeout(wait, 30);
    });
    if (late === null) reject(new Error('no text'));
    else resolve(late);
    const copied = await answer;
    await new Promise((wait) => {
      setTimeout(wait, 30);
    });
    return { before, copied, lost };
  }, text);

check('a text still to come is promised to the clipboard within the click', async (page) => {
  await clipboard(page);
  assert.deepEqual(await copyLate(page, 'late'), { before: ['item'], copied: true, lost: [] });
  assert.deepEqual((await taken(page)).copied, ['item: late']);
});

check('a text that never comes copies nothing, and says so', async (page) => {
  await clipboard(page);
  assert.deepEqual(await copyLate(page, null), { before: ['item'], copied: false, lost: [] });
  assert.deepEqual((await taken(page)).copied, []);
});

check('a text that never comes is told also where it cannot be promised', async (page) => {
  await clipboard(page, { without: ['item'] });
  assert.deepEqual(await copyLate(page, null), { before: [], copied: false, lost: [] });
  assert.deepEqual((await taken(page)).copied, []);
});

check('a clipboard that takes no promise gets the text once it is there', async (page) => {
  await clipboard(page, { without: ['item'] });
  assert.deepEqual(await copyLate(page, 'late'), { before: [], copied: true, lost: [] });
  assert.deepEqual((await taken(page)).copied, ['text: late']);
});

check('clipboard items that take no promise are done without', async (page) => {
  await clipboard(page);
  await page.evaluate(() => {
    Object.defineProperty(window, 'ClipboardItem', {
      value: class {
        constructor() {
          throw new TypeError('not a Blob');
        }
      },
    });
  });
  assert.deepEqual(await copyLate(page, 'late'), { before: [], copied: true, lost: [] });
  assert.deepEqual((await taken(page)).copied, ['text: late']);
  // One that never comes leaves no error behind either.
  assert.deepEqual(await copyLate(page, null), { before: ['text'], copied: false, lost: [] });
});

check('a page given no clipboard copies the late text the older way', async (page) => {
  await clipboard(page, { without: ['clipboard'] });
  assert.deepEqual(await copyLate(page, 'late'), { before: [], copied: true, lost: [] });
  assert.deepEqual((await taken(page)).copied, ['command: late']);
});

check('a promise the clipboard refuses is followed by the text itself', async (page) => {
  await clipboard(page, { refuse: ['item'] });
  assert.deepEqual(await copyLate(page, 'late'), { before: ['item'], copied: true, lost: [] });
  assert.deepEqual((await taken(page)).copied, ['text: late']);
});

check('a late text refused every way is not said to be copied', async (page) => {
  await clipboard(page, { refuse: ['item', 'text', 'command'] });
  assert.deepEqual(await copyLate(page, 'late'), { before: ['item'], copied: false, lost: [] });
});

// The tab, the browser and its storage

check("the tab's icon changes, and names what it says", async (page) => {
  const icon = () =>
    page.evaluate(() => {
      const link = document.getElementById('favicon');
      return [link?.getAttribute('href'), link?.getAttribute('data-state')];
    });
  const set = (
    /** @type {string} */ url,
    /** @type {'none' | 'unread' | 'highlight' | undefined} */ state
  ) =>
    page.evaluate(({ to, says }) => window.sharedHelperTests.dom.setFavicon(to, says), {
      to: url,
      says: state,
    });
  await set('data:,unread', 'unread');
  assert.deepEqual(await icon(), ['data:,unread', 'unread']);
  await set('data:,highlight', 'highlight');
  assert.deepEqual(await icon(), ['data:,highlight', 'highlight']);
  await set('data:,plain', undefined);
  assert.deepEqual(await icon(), ['data:,plain', 'none']);
  // A page without an icon is left alone.
  await page.evaluate(() => document.getElementById('favicon')?.remove());
  await set('data:,unread', 'unread');
  assert.deepEqual(await icon(), [undefined, undefined]);
});

check('the permission to notify is asked by its name, and never held without', async (page) => {
  const held = () =>
    page.evaluate(() =>
      /** @type {const} */ (['default', 'granted', 'denied']).filter((permission) =>
        window.sharedHelperTests.dom.notificationPermission(permission)
      )
    );
  for (const permission of ['default', 'granted', 'denied']) {
    await page.evaluate((now) => {
      Object.defineProperty(window, 'Notification', {
        value: { permission: now },
        configurable: true,
      });
    }, permission);
    assert.deepEqual(await held(), [permission]);
  }
  await page.evaluate(() => Reflect.deleteProperty(window, 'Notification'));
  assert.deepEqual(await held(), []);
});

check('a browser with storage is told to have it, also twice', async (page) => {
  const has = () => page.evaluate(() => window.sharedHelperTests.checkIndexedDBSupport());
  assert.equal(await has(), true);
  assert.equal(await has(), true);
});

check('the colors of names are eight, and differ from the text in both themes', async (page) => {
  const { light, dark } = await page.evaluate(() => ({
    light: window.sharedHelperTests.nameColors('light'),
    dark: window.sharedHelperTests.nameColors('dark'),
  }));
  for (const { colors, text } of [light, dark]) {
    const drawn = Object.values(colors);
    assert.equal(drawn.length, 8);
    assert.equal(new Set(drawn).size, 8);
    assert.ok(!drawn.includes(text), 'a name is drawn as the text around it');
  }
  assert.deepEqual(Object.keys(light.colors).sort(), Object.keys(dark.colors).sort());
  assert.notDeepEqual(light.colors, dark.colors);
});

// Keys

/**
 * Hands every key pressed in the page to one of the key helpers, and notes
 * the calls and whether the page's own answer to the key was prevented.
 *
 * @param {Page} page
 * @param {'tab' | 'arrows' | 'enter'} helper
 */
const hearKeys = (page, helper) =>
  page.evaluate((which) => {
    const { onTabPress, preventScrollWithArrowKey, onEnterOrSpace } =
      window.sharedHelperTests.keyboard;
    window.heard = [];
    document.getElementById('stage')?.addEventListener('keydown', (evt) => {
      let called = false;
      if (which === 'tab') {
        onTabPress(evt, () => {
          called = true;
        });
      } else if (which === 'arrows') {
        preventScrollWithArrowKey(/** @type {any} */ (evt));
      } else {
        onEnterOrSpace((given) => {
          called = given === evt;
        })(evt);
      }
      if (called || evt.defaultPrevented) {
        window.heard.push([evt.key, called, evt.defaultPrevented]);
      }
    });
  }, helper);
/** @param {Page} page */
const heard = (page) => page.evaluate(() => window.heard);

check('Tab is taken from the page, and Shift+Tab is not', async (page) => {
  await stage(page, '<button id="one">1</button><button id="two">2</button>');
  await hearKeys(page, 'tab');
  const focused = () => page.evaluate(() => document.activeElement?.id);
  await page.focus('#one');
  await page.keyboard.press('a');
  await page.keyboard.press('Tab');
  assert.equal(await focused(), 'one');
  assert.deepEqual(await heard(page), [['Tab', true, true]]);
  await page.focus('#two');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await focused(), 'one');
  assert.equal((await heard(page)).length, 1);
});

check('the arrow keys do not scroll what lies behind, and other keys do', async (page) => {
  await stage(
    page,
    '<div id="list" tabindex="0" style="height:100px;overflow:auto"><div style="height:2000px"></div></div>'
  );
  await hearKeys(page, 'arrows');
  await page.focus('#list');
  for (const key of ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight']) {
    await page.keyboard.press(key);
  }
  assert.deepEqual(await heard(page), [
    ['ArrowDown', false, true],
    ['ArrowUp', false, true],
    ['ArrowLeft', false, true],
    ['ArrowRight', false, true],
  ]);
  assert.equal(await page.evaluate(() => document.getElementById('list')?.scrollTop), 0);
  await page.keyboard.press('Control+ArrowRight');
  await page.keyboard.press('PageDown');
  await page.waitForFunction(() => (document.getElementById('list')?.scrollTop ?? 0) > 0);
  assert.equal((await heard(page)).length, 4);
});

check('Enter and Space press what has the focus, alone and once', async (page) => {
  await stage(page, '<div id="row" role="button" tabindex="0">Row</div>');
  await hearKeys(page, 'enter');
  await page.focus('#row');
  for (const key of ['Enter', 'Space', 'a', 'Shift+Enter', 'Control+Enter', 'Escape']) {
    await page.keyboard.press(key);
  }
  assert.deepEqual(await heard(page), [
    ['Enter', true, true],
    [' ', true, true],
  ]);
});

/**
 * Hears Escape as a dialog around the page does. What an Escape then did: it
 * closed the dialog, or was kept; and whether the page behind heard it.
 *
 * @param {Page} page
 */
const hearEscape = (page) =>
  page.evaluate(() => {
    window.heard = [];
    const seen = { closes: false, behind: false };
    document.getElementById('stage')?.addEventListener('keydown', (evt) => {
      if (evt.key !== 'Escape') return;
      seen.closes = window.sharedHelperTests.keyboard.stopPropagation(evt);
    });
    window.addEventListener('keydown', () => {
      seen.behind = true;
    });
    window.release = () => {
      const result = { ...seen };
      seen.closes = false;
      seen.behind = false;
      return result;
    };
  });
const CLOSES = { closes: true, behind: false };
const STAYS = { closes: false, behind: true };
/** @param {Page} page */
const escape = async (page) => {
  await page.evaluate(() => window.release());
  await page.keyboard.press('Escape');
  return page.evaluate(() => window.release());
};

check('Escape closes a dialog and goes no further, also from an untouched field', async (page) => {
  await stage(
    page,
    '<button id="b">b</button><input id="empty"><input id="given" value="Ann"><input id="box" type="checkbox">'
  );
  await hearEscape(page);
  for (const id of ['b', 'empty', 'given', 'box']) {
    await page.focus(`#${id}`);
    assert.deepEqual(await escape(page), CLOSES, id);
  }
  await page.keyboard.press('Space');
  assert.deepEqual(await escape(page), CLOSES, 'a box that was ticked');
});

check('Escape never closes over text typed and not saved', async (page) => {
  const types = ['text', 'search', 'email', 'url', 'tel', 'password', 'number'];
  await stage(
    page,
    `${types.map((type) => `<input id="${type}" type="${type}">`).join('')}
     <input id="bare"><textarea id="area"></textarea>`
  );
  await hearEscape(page);
  for (const id of [...types, 'bare', 'area']) {
    await page.focus(`#${id}`);
    await page.keyboard.type('12');
    assert.deepEqual(await escape(page), STAYS, id);
    // A search field may clear itself on Escape; then there is nothing to lose.
    if (id !== 'search') assert.deepEqual(await escape(page), STAYS, `${id}, again`);
  }
});

check('Escape closes once the typed text is gone, or is what was there before', async (page) => {
  await stage(page, '<input id="field" value="Ann"><button id="b">b</button>');
  await hearEscape(page);
  await page.focus('#field');
  await page.keyboard.press('End');
  await page.keyboard.type('a');
  assert.deepEqual(await escape(page), STAYS);
  await page.keyboard.press('Backspace');
  assert.deepEqual(await escape(page), CLOSES, 'the text it had');
  await page.keyboard.press('Backspace');
  assert.deepEqual(await escape(page), STAYS, 'a shorter text');
  await page.fill('#field', '');
  assert.deepEqual(await escape(page), CLOSES, 'no text');
  await page.fill('#field', 'Bea');
  assert.deepEqual(await escape(page), STAYS, 'another text');
  await page.focus('#b');
  assert.deepEqual(await escape(page), CLOSES, 'the focus is elsewhere');
});

check('text is saved when the app says so, not when its form is sent', async (page) => {
  await stage(
    page,
    '<form id="form" action="javascript:void 0"><input id="field" value="Ann"></form><button id="b"></button>'
  );
  await hearEscape(page);
  await page.focus('#field');
  await page.keyboard.press('End');
  await page.keyboard.type('a');
  await page.evaluate(() => {
    const form = /** @type {HTMLFormElement} */ (document.getElementById('form'));
    form.addEventListener('submit', (evt) => evt.preventDefault());
    form.requestSubmit();
  });
  assert.deepEqual(await escape(page), STAYS, 'sent, not saved');
  await page.evaluate(() =>
    window.sharedHelperTests.keyboard.markSaved(document.getElementById('field'))
  );
  assert.deepEqual(await escape(page), CLOSES, 'saved');
  await page.keyboard.press('Backspace');
  assert.deepEqual(await escape(page), STAYS, 'the text from before the save is unsaved now');
  // What is no text field, or is gone, is left alone.
  await page.evaluate(() => {
    const { markSaved } = window.sharedHelperTests.keyboard;
    markSaved(null);
    markSaved(undefined);
    markSaved(document.getElementById('b'));
  });
});

check('text the browser filled in by itself counts as unsaved', async (page) => {
  await stage(page, '<input id="field">');
  await hearEscape(page);
  await page.evaluate(() => {
    const field = /** @type {HTMLInputElement} */ (document.getElementById('field'));
    field.focus();
    field.value = 'filled';
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.deepEqual(await escape(page), STAYS);
});

check('Escape is left to a message editor and to an input method', async (page) => {
  await stage(page, '<div id="editor" contenteditable="true"></div><input id="field">');
  await hearEscape(page);
  await page.focus('#editor');
  assert.deepEqual(await escape(page), STAYS, 'an editor');
  await page.focus('#field');
  const composing = (/** @type {{ isComposing?: boolean, keyCode?: number }} */ init) =>
    page.evaluate((how) => {
      window.release();
      document
        .getElementById('field')
        ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, ...how }));
      return window.release();
    }, init);
  assert.deepEqual(await composing({ isComposing: true }), STAYS, 'a composition');
  assert.deepEqual(await composing({ keyCode: 229 }), STAYS, 'the end of a composition');
  assert.deepEqual(await composing({ keyCode: 27 }), CLOSES);
});

// The search of a list, and the set of joined rooms

const NAMES = ['Rose garden', 'Gardens', 'Kitchen', 'Garden'];
const FOUND = ['Garden', 'Gardens', 'Rose garden'];
/** Names read one millisecond each: a search over them takes many slices. */
const MANY = Array.from({ length: 60 }, (_, i) => `name ${i}`);
/**
 * Waits for a result of so many names.
 *
 * @param {Page} page
 * @param {number} count
 */
const showsItems = (page, count) =>
  page.waitForFunction(
    (length) => window.sharedHelperTests.search.shown()?.items.length === length,
    count
  );

check('a search shows nothing until asked, then its result at once, in order', async (page) => {
  const seen = await page.evaluate((names) => {
    const { search } = window.sharedHelperTests;
    search.mount({ list: names });
    const before = search.shown();
    const asked = search.ask(' GARDEN ');
    return { before, asked };
  }, NAMES);
  assert.equal(seen.before, undefined);
  assert.equal(seen.asked?.query, 'garden');
  assert.deepEqual([...(seen.asked?.items ?? [])].sort(), FOUND);
  assert.equal(seen.asked?.items[0], 'Garden');
});

check('a new list is searched for the same words, the old result kept meanwhile', async (page) => {
  await page.evaluate((names) => {
    const { search } = window.sharedHelperTests;
    search.mount({ list: names, slow: 1 });
    search.ask('name 1');
  }, MANY);
  await showsItems(page, 11);
  const during = await page.evaluate(
    (names) => {
      const { search } = window.sharedHelperTests;
      search.forget();
      search.change({ list: names });
      return search.shown()?.items.length;
    },
    [...MANY, 'name 100']
  );
  assert.equal(during, 11, 'the old result is not kept');
  await showsItems(page, 12);
  const { history, identities } = await page.evaluate(() => ({
    history: window.sharedHelperTests.search.history().map((result) => result?.items.length),
    identities: window.sharedHelperTests.search.identities(),
  }));
  // Never empty nor in part on the way, and one change of what is shown.
  assert.deepEqual([...new Set(history)], [11, 12]);
  assert.equal(identities.results, 2);
});

check('another limit runs the search again, and keeps to it', async (page) => {
  await page.evaluate((names) => {
    const { search } = window.sharedHelperTests;
    search.mount({ list: names });
    search.ask('garden');
    search.change({ limit: 2 });
  }, NAMES);
  await showsItems(page, 2);
  await page.evaluate(() => window.sharedHelperTests.search.change({ limit: undefined }));
  await showsItems(page, 3);
});

check("another scope never shows the last one's result", async (page) => {
  await page.evaluate((names) => {
    const { search } = window.sharedHelperTests;
    search.mount({ list: names, scope: 'rooms', slow: 1 });
    search.ask('name');
  }, MANY);
  await showsItems(page, 60);
  const during = await page.evaluate((names) => {
    const { search } = window.sharedHelperTests;
    search.forget();
    search.change({ list: names, scope: 'spaces' });
    return search.shown() ?? null;
  }, MANY.slice(20));
  assert.equal(during, null);
  await showsItems(page, 40);
  const history = await page.evaluate(() =>
    window.sharedHelperTests.search.history().map((result) => result?.items.length ?? null)
  );
  assert.deepEqual([...new Set(history)], [60, null, 40]);
});

check('a result is the same object until the next, and so are the two handlers', async (page) => {
  const still = await page.evaluate((names) => {
    const { search } = window.sharedHelperTests;
    search.mount({ list: names });
    search.ask('garden');
    search.forget();
    search.change({});
    search.change({});
    const before = search.identities();
    search.change({ list: [...names, 'Garden shed'] });
    return before;
  }, NAMES);
  assert.deepEqual(still, { results: 1, search: 1, reset: 1 });
  // The handlers stay also when the list changes.
  await showsItems(page, 4);
  assert.deepEqual(await page.evaluate(() => window.sharedHelperTests.search.identities()), {
    results: 2,
    search: 1,
    reset: 1,
  });
});

check('a reset clears the result, and a new list does not bring it back', async (page) => {
  const seen = await page.evaluate(async (names) => {
    const { search } = window.sharedHelperTests;
    search.mount({ list: names });
    search.ask('garden');
    search.reset();
    const after = search.shown();
    search.change({ list: [...names, 'Garden shed'] });
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
    const later = search.shown();
    return { after, later, again: search.ask('garden')?.items.length };
  }, NAMES);
  assert.deepEqual(seen, { after: undefined, later: undefined, again: 4 });
});

check('a reset ends a search that is still running', async (page) => {
  const after = await page.evaluate(async (names) => {
    const { search } = window.sharedHelperTests;
    search.mount({ list: names, slow: 1 });
    search.ask('name');
    search.reset();
    await new Promise((resolve) => {
      setTimeout(resolve, 300);
    });
    return search.shown() ?? null;
  }, MANY);
  assert.equal(after, null);
});

check('a page that is gone searches no further', async (page) => {
  const seen = await page.evaluate(async (names) => {
    const { search } = window.sharedHelperTests;
    search.mount({ list: names, slow: 1 });
    search.ask('name');
    const during = search.read();
    search.unmount();
    await new Promise((resolve) => {
      setTimeout(resolve, 300);
    });
    return { during, after: search.read() };
  }, MANY);
  assert.ok(seen.during > 0 && seen.during < MANY.length, `${seen.during} names read in one go`);
  assert.equal(seen.after, seen.during);
});

check('the set of joined rooms is the same until the rooms change', async (page) => {
  assert.deepEqual(await page.evaluate(() => window.sharedHelperTests.rooms()), [
    { rooms: ['!a', '!b'], same: true },
    { rooms: ['!a', '!b'], same: true },
    { rooms: ['!a', '!b', '!c'], same: false },
    { rooms: ['!b', '!c'], same: false },
  ]);
});

// Edge cases

check('a browser that says "canceled" before it gives the file loses none', async (page) => {
  const opened = page.waitForEvent('filechooser');
  const picked = page.evaluate(async () => {
    const file = await window.sharedHelperTests.dom.selectFile('');
    return file instanceof File ? file.name : 'none';
  });
  const chooser = await opened;
  await chooser.element().evaluate((input) => input.dispatchEvent(new Event('cancel')));
  await chooser.setFiles(upload('a.txt', 'late'));
  assert.equal(await picked, 'a.txt');
});

/**
 * Loads a video made in the page: how long that took, and what came of it.
 *
 * @param {Page} page
 * @param {'nothing' | 'sound'} of
 */
const loadMade = (page, of) =>
  page.evaluate(async (what) => {
    const { loadVideoElement, getThumbnail } = window.sharedHelperTests.dom;
    const url = URL.createObjectURL(await window.sharedHelperTests.makeVideo(what));
    const start = performance.now();
    const video = await loadVideoElement(url);
    const took = performance.now() - start;
    const none = (await getThumbnail(video, 32, 24)) === undefined;
    return { size: [video.videoWidth, video.videoHeight], took, none };
  }, of);

check('a video with sound alone is given without a wait for a picture', async (page) => {
  const { size, took, none } = await loadMade(page, 'sound');
  assert.deepEqual({ size, none }, { size: [0, 0], none: true });
  assert.ok(took < 2000, `took ${took} ms`);
});

const checkTransparent =
  browser.browserType().name() === 'firefox'
    ? (/** @type {string} */ name) => console.log(`SKIP ${name}: Firefox shows it black`)
    : check;
checkTransparent(
  'a video that begins transparent is not waited for as long as one to come',
  async (page) => {
    const { size, took, none } = await loadMade(page, 'nothing');
    assert.deepEqual({ size, none }, { size: [64, 48], none: true });
    assert.ok(took < 2000, `took ${took} ms`);
  }
);

checkTransparent('the still of a transparent video is made without a long wait', async (page) => {
  const { took, size } = await page.evaluate(async () => {
    const { videoStill, makeVideo } = window.sharedHelperTests;
    const url = URL.createObjectURL(await makeVideo('nothing'));
    const start = performance.now();
    const still = await videoStill(url);
    return { took: performance.now() - start, size: still.size };
  });
  assert.ok(size > 0, 'a card is not left without its picture');
  assert.ok(took < 2500, `took ${took} ms`);
  console.log(`still of a transparent video: ${Math.round(took)} ms`);
});

check('a video is in the page, unseen, only while its picture is taken', async (page) => {
  const seen = await page.evaluate(async () => {
    const { loadVideoElement } = window.sharedHelperTests.dom;
    const { drawImage } = CanvasRenderingContext2D.prototype;
    const url = URL.createObjectURL(await window.sharedHelperTests.makeVideo());
    /** @type {unknown[]} */
    const drawnFrom = [];
    CanvasRenderingContext2D.prototype.drawImage = function draw(/** @type {any[]} */ ...given) {
      const box = given[0].getBoundingClientRect();
      const { opacity } = getComputedStyle(given[0]);
      drawnFrom.push([given[0].isConnected, box.width, box.height, opacity].join(' '));
      Reflect.apply(drawImage, this, given);
    };
    await loadVideoElement(url);
    await loadVideoElement('data:video/webm,none').catch(() => undefined);
    return { drawnFrom: [...new Set(drawnFrom)], left: document.querySelectorAll('video').length };
  });
  assert.deepEqual(seen, { drawnFrom: ['true 1 1 0'], left: 0 });
});

check('a video that was prepared, or could not be, is let go of', async (page) => {
  const left = await page.evaluate(async () => {
    const { createObjectURL, revokeObjectURL } = URL;
    const video = await window.sharedHelperTests.makeVideo();
    /** @type {Set<string>} */
    const kept = new Set();
    URL.createObjectURL = (of) => {
      const url = createObjectURL.call(URL, of);
      kept.add(url);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      kept.delete(url);
      revokeObjectURL.call(URL, url);
    };
    await window.sharedHelperTests.prepareVideo(video);
    const afterOne = kept.size;
    await window.sharedHelperTests.prepareVideo(
      new File(['no video'], 'broken.webm', { type: 'video/webm' })
    );
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
    return [afterOne, kept.size];
  });
  assert.deepEqual(left, [0, 0]);
});

check('a browser that draws videos in its page alone sends the picture, too', async (page) => {
  const seen = await page.evaluate(async () => {
    const { drawImage } = CanvasRenderingContext2D.prototype;
    const file = await window.sharedHelperTests.makeVideo();
    CanvasRenderingContext2D.prototype.drawImage = function draw(/** @type {any[]} */ ...given) {
      if (given[0] instanceof HTMLVideoElement && !given[0].isConnected) return;
      Reflect.apply(drawImage, this, given);
    };
    const { content, thumbnail } = await window.sharedHelperTests.prepareVideo(file);
    const bitmap = thumbnail && (await createImageBitmap(thumbnail.blob));
    const context = document.createElement('canvas').getContext('2d');
    if (bitmap) context?.drawImage(bitmap, 0, 0);
    const [red = 0] = context?.getImageData(16, 12, 1, 1).data ?? [];
    const info = /** @type {any} */ (content.info);
    return { red: red > 200, hash: info.thumbnail_info['xyz.amorgan.blurhash'] };
  });
  assert.equal(seen.red, true);
  // The average color follows the size and the strongest part: red is all of
  // the first of its three.
  const digits =
    '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';
  const average = [...seen.hash.slice(2, 6)].reduce((sum, c) => sum * 83 + digits.indexOf(c), 0);
  assert.ok(average >= 0xf00000, `the average color is ${average.toString(16)}`);
});

check('a thumbnail taken as soon as the video is given has its picture', async (page) => {
  const reds = await page.evaluate(async () => {
    const { loadVideoElement, getThumbnail } = window.sharedHelperTests.dom;
    const url = URL.createObjectURL(await window.sharedHelperTests.makeVideo());
    const seen = [];
    for (let i = 0; i < 15; i += 1) {
      const thumbnail = await getThumbnail(await loadVideoElement(url), 32, 24);
      const bitmap = thumbnail && (await createImageBitmap(thumbnail));
      const context = document.createElement('canvas').getContext('2d');
      if (bitmap) context?.drawImage(bitmap, 0, 0);
      seen.push((context?.getImageData(16, 12, 1, 1).data[0] ?? 0) > 200);
    }
    return seen;
  });
  assert.deepEqual(reds, new Array(15).fill(true));
});

check('a video whose picture never comes has a size, and no black thumbnail', async (page) => {
  const seen = await page.evaluate(async () => {
    const { loadVideoElement, getThumbnail } = window.sharedHelperTests.dom;
    const { drawImage } = CanvasRenderingContext2D.prototype;
    const url = URL.createObjectURL(await window.sharedHelperTests.makeVideo());
    // A video without a frame draws nothing.
    CanvasRenderingContext2D.prototype.drawImage = function draw(/** @type {any[]} */ ...given) {
      if (!(given[0] instanceof HTMLVideoElement)) Reflect.apply(drawImage, this, given);
    };
    const video = await loadVideoElement(url);
    const none = (await getThumbnail(video, 32, 24)) === undefined;
    const unloaded = (await getThumbnail(document.createElement('video'), 8, 8)) === undefined;
    return { size: [video.videoWidth, video.videoHeight], none, unloaded };
  });
  assert.deepEqual(seen, { size: [64, 48], none: true, unloaded: true });
});

/**
 * Copies the older way from a click on `#copy`, with the browser's own
 * command, and gives the answer and what is on the clipboard then.
 *
 * @param {Page} page
 * @param {string} text
 */
const copyTheOlderWay = async (page, text) => {
  return withClipboard(async () => {
    assert.equal(await clipboardByHand(page, 'from before'), 'from before');
    await page.evaluate(async (given) => {
      window.done = [];
      Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
      document.getElementById('copy')?.addEventListener('click', async () => {
        window.done.push(await window.sharedHelperTests.dom.copyToClipboard(given));
      });
    }, text);
    await page.click('#copy');
    await page.waitForFunction(() => window.done.length === 1);
    const seen = await page.evaluate(() => ({
      answer: window.done[0],
      left: document.querySelectorAll('textarea').length,
    }));
    return { ...seen, copied: await clipboardByHand(page) };
  });
};

check('the older way of copying keeps lines, and texts of any length', async (page) => {
  await stage(page, '<button id="copy">Copy</button>');
  const text = `first line\n\n\tthird line\n${'long '.repeat(30_000)}end`;
  const seen = await copyTheOlderWay(page, text);
  assert.equal(seen.answer, true);
  assert.equal(seen.copied.replaceAll('\r\n', '\n') === text, true, 'another text');
  assert.equal(seen.left, 0);
});

check('the older way does not say that no text was copied', async (page) => {
  await stage(page, '<button id="copy">Copy</button>');
  assert.deepEqual(await copyTheOlderWay(page, ''), {
    answer: false,
    copied: 'from before',
    left: 0,
  });
});

check('the older way leaves the focus and the selection where they were', async (page) => {
  await stage(page, '<p id="words">some words</p><button id="copy">Copy</button>');
  await page.evaluate(() => {
    const button = document.getElementById('copy');
    // As the app's buttons in a menu do, so that the selection stays.
    button?.addEventListener('mousedown', (evt) => evt.preventDefault());
    button?.focus();
    const words = document.getElementById('words')?.firstChild;
    if (words) document.getSelection()?.setBaseAndExtent(words, 0, words, 4);
  });
  assert.equal((await copyTheOlderWay(page, 'a link')).copied, 'a link');
  assert.deepEqual(
    await page.evaluate(() => [document.activeElement?.id, document.getSelection()?.toString()]),
    ['copy', 'some']
  );
});

check('the older way copies in a dialog that holds the focus', async (page) => {
  await stage(page, '<div id="dialog" role="dialog"><button id="copy">Copy</button></div>');
  await page.evaluate(() => {
    const dialog = document.getElementById('dialog');
    document.addEventListener('focusin', (evt) => {
      if (evt.target instanceof Node && dialog?.contains(evt.target)) return;
      document.getElementById('copy')?.focus();
    });
  });
  const seen = await copyTheOlderWay(page, 'a key');
  assert.deepEqual(seen, { answer: true, copied: 'a key', left: 0 });
});

check('a search for blanks alone is none, and shows the whole list again', async (page) => {
  const seen = await page.evaluate((names) => {
    const { search } = window.sharedHelperTests;
    search.mount({ list: names });
    const words = search.ask('garden')?.items.length;
    return { words, blanks: search.ask(' \u3000 ') ?? null, again: search.ask('kit')?.items };
  }, NAMES);
  assert.deepEqual(seen, { words: 3, blanks: null, again: ['Kitchen'] });
});

/** @type {string[]} */
const failed = [];
try {
  const chosen = checks.filter(({ name }) => !only || name.includes(only));
  assert.ok(chosen.length > 0, `no check is named "${only}"`);
  const waiting = [...chosen];
  const worker = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      /** @type {string[]} */
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let limit;
      try {
        await page.route(`${base}/made-videos/*`, (route) => {
          const [name] = /[a-z]+(?=\.webm$)/.exec(route.request().url()) ?? [];
          return route.fulfill({ contentType: 'video/webm', body: VIDEOS[name ?? ''] });
        });
        await page.goto(`${base}/tests/shared-helpers.html`);
        await page.waitForFunction(() => window.sharedHelperTests);
        // A promise of the page that never settles fails its check alone.
        await Promise.race([
          next.run(page),
          new Promise((_, reject) => {
            limit = setTimeout(() => reject(new Error('took over 30 seconds')), 30_000);
          }),
        ]);
        assert.deepEqual(errors, []);
      } catch (error) {
        failed.push(next.name);
        console.error(`FAILED: ${next.name}\n${error instanceof Error ? error.stack : error}\n`);
      } finally {
        clearTimeout(limit);
        await context.close();
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  assert.deepEqual(failed, [], 'checks failed');
  console.log(`shared-helpers: all ${chosen.length} passed`);
} finally {
  await browser.close();
}
