// What the composer's suites share: the message box of an open room in the
// whole app (`mainView.mjs`), the files a person gives it, the board they
// wait on, and what the backend gets of it all.

import { eventually, mainViewSuite } from './mainView.mjs';
import { encodePng } from './png.mjs';

export { eventually };

export const ATTIC = '!attic:example.org';
export const TRAIL = '!trail:example.org';
export const HARBOR = '!harbor:example.org';
export const inAttic = { at: `/home/${ATTIC}/` };
export const inHarbor = { at: `/home/${HARBOR}/` };

/** A file with these words in it. */
export const words = (name, text = `What ${name} says`, mimeType = 'text/plain') => ({
  name,
  mimeType,
  buffer: Buffer.from(text),
});

/** A picture of one color, or of `draw`. */
export const picture = (name, width = 40, height = 30, draw = () => [200, 80, 40]) => ({
  name,
  mimeType: 'image/png',
  buffer: encodePng(width, height, draw),
});

/** Runs in the page: files as a person has them, from what a suite can hand over. */
const PAGE_FILES = `(given) => given.map(({ name, mimeType, base64 }) => {
  const bytes = Uint8Array.from(atob(base64), (letter) => letter.charCodeAt(0));
  return new File([bytes], name, { type: mimeType });
})`;
const given = (files) =>
  files.map(({ name, mimeType, buffer }) => ({
    name,
    mimeType,
    base64: buffer.toString('base64'),
  }));

/** The composer of the room that is open. */
export class Composer {
  constructor(view) {
    this.view = view;
    this.page = view.page;
    this.box = view.composer;
    this.board = view.page.getByTestId('upload-board');
    /** The messages on their way to the send queue, above the board. */
    this.cards = view.page.locator('[data-outbox-entry]');
    this.keys = view.page.keyboard;
  }

  /** The room of this name is open, and its box takes what is given. */
  async open(name) {
    if ((await this.view.title.count()) === 0 || (await this.view.title.innerText()) !== name) {
      await this.view.openRoom(name);
    }
    await eventually(() => this.view.title.innerText(), name, 'the room that is open');
    await this.view.button('Attach').and(this.page.locator(':enabled')).waitFor();
  }

  /** Chooses files as the button beside the box asks for them. */
  async attach(...files) {
    const asked = this.page.waitForEvent('filechooser');
    await this.view.button('Attach').click();
    const chooser = await asked;
    await chooser.setFiles(files);
  }

  /** Pastes files into the box, with these words if any. */
  async paste(files, text) {
    await this.box.click();
    await this.page.evaluate(
      ([make, list, plain]) => {
        const data = new DataTransfer();
        // eslint-disable-next-line no-eval
        window
          .eval(make)(list)
          .forEach((file) => data.items.add(file));
        if (plain !== undefined) data.setData('text/plain', plain);
        const all = { bubbles: true, cancelable: true };
        const pasted = new ClipboardEvent('paste', { clipboardData: data, ...all });
        // Firefox leaves out what a page gives it.
        Object.defineProperty(pasted, 'clipboardData', { value: data });
        const untouched = document.activeElement.dispatchEvent(pasted);
        // Then the browser says what it is about to put into the field.
        if (untouched && plain !== undefined) {
          document.activeElement.dispatchEvent(
            new InputEvent('beforeinput', {
              inputType: 'insertFromPaste',
              dataTransfer: data,
              ...all,
            })
          );
        }
      },
      [PAGE_FILES, given(files), text]
    );
  }

  /**
   * Drags files over the middle of a part of the page and lets go there, or
   * does only some of these `steps`. Says of each whether the page took it.
   */
  async drag(files, over, steps = ['dragenter', 'dragover', 'drop']) {
    const box = await over.boundingBox();
    return this.page.evaluate(
      ([make, list, x, y, events]) => {
        const data = new DataTransfer();
        // eslint-disable-next-line no-eval
        window
          .eval(make)(list)
          .forEach((file) => data.items.add(file));
        const target = document.elementFromPoint(x, y);
        return events.map(
          (type) =>
            !target.dispatchEvent(
              new DragEvent(type, {
                dataTransfer: data,
                bubbles: true,
                cancelable: true,
                clientX: x,
                clientY: y,
              })
            )
        );
      },
      [PAGE_FILES, given(files), box.x + box.width / 2, box.y + box.height / 2, steps]
    );
  }

  drop(...files) {
    return this.drag(files, this.view.timeline);
  }

  /** Files or folders of this machine dragged into the page, as the system does it. */
  async dropFromDisk(paths, over = this.view.timeline) {
    const box = await over.boundingBox();
    const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const cdp = await this.view.context.newCDPSession(this.page);
    const data = { items: [], files: paths, dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await cdp.send('Input.dispatchDragEvent', { type, ...at, data });
    }
    await cdp.detach();
  }

  /** The files on the board from top to bottom, line by line as they read. */
  async staged() {
    if ((await this.board.count()) === 0) return [];
    return this.board.evaluate((board) => {
      const buttons = Array.from(board.querySelectorAll('[aria-label="Cancel Upload"]'));
      const alone = (element) =>
        element.querySelectorAll('[aria-label="Cancel Upload"]').length === 1 &&
        !Array.from(element.querySelectorAll('button')).some(
          (one) => one.innerText.trim() === 'Files'
        );
      return buttons.map((button) => {
        let card = button;
        while (alone(card.parentElement) || card === button) card = card.parentElement;
        return card.innerText
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line !== '');
      });
    });
  }

  /** Waits until the board has these files, in this order. */
  async has(...expected) {
    const names = async () =>
      (await this.staged()).map(([first, second]) => (/^\d+$/.test(first) ? second : first));
    await eventually(names, expected, 'on the board');
  }

  /** The part of the board that is one file's. */
  card(name) {
    const alone =
      'count(.//button[@aria-label="Cancel Upload"])=1 and not(.//button[normalize-space()="Files"])';
    return this.board
      .getByText(name, { exact: true })
      .first()
      .locator(`xpath=ancestor::div[${alone}][last()]`);
  }

  /** What stands in the box, without what the editor puts there itself. */
  written() {
    return this.box.evaluate((box) => {
      const copy = box.cloneNode(true);
      copy.querySelectorAll('[data-slate-placeholder]').forEach((one) => one.remove());
      return Array.from(copy.querySelectorAll('[data-slate-node="element"]'), (line) =>
        line.textContent.replaceAll('\uFEFF', '')
      ).join('\n');
    });
  }

  async write(text) {
    await this.box.click();
    await this.keys.type(text);
    await eventually(
      async () => (await this.written()).replaceAll('\n', '').includes(text),
      true,
      `written: ${text}`
    );
  }

  async holds(text) {
    await eventually(() => this.written(), text, 'in the message box');
  }

  async send() {
    await this.box.click();
    await this.keys.press('Enter');
  }

  /**
   * Every message the backend got, in order: the room, and the name of a file
   * or the words of a text.
   */
  async went() {
    return (await this.calls()).map(({ params }) => [
      params.roomId,
      params.filename ?? params.content.body,
    ]);
  }

  /** The commands that sent something, with the account of each. */
  async calls() {
    const calls = await this.page.evaluate(() => window.mockBackend.calls());
    return calls.filter(({ method }) =>
      ['timeline.send', 'timeline.sendAttachment'].includes(method)
    );
  }

  /** Files take as long to read as the suite wants: until `letRead`. */
  async holdReading() {
    await this.page.evaluate(() => {
      const { arrayBuffer } = Blob.prototype;
      Blob.prototype.arrayBuffer = function read() {
        return new Promise((resolve) => {
          const go = () => {
            Blob.prototype.arrayBuffer = arrayBuffer;
            resolve(arrayBuffer.call(this));
          };
          window.addEventListener('let-read', go, { once: true });
        });
      };
    });
  }

  async letRead() {
    await this.page.evaluate(() => window.dispatchEvent(new Event('let-read')));
  }

  /** Pictures take as long to compress as the suite wants: until `letCompress`. */
  async holdCompressing() {
    await this.page.evaluate(() => {
      const { createImageBitmap } = window;
      const go = new Promise((resolve) => {
        window.addEventListener('let-compress', resolve, { once: true });
      });
      window.createImageBitmap = async (...args) => {
        await go;
        return Reflect.apply(createImageBitmap, window, args);
      };
    });
  }

  async letCompress() {
    await this.page.evaluate(() => window.dispatchEvent(new Event('let-compress')));
  }

  async sent(...expected) {
    await eventually(() => this.went(), expected, 'sent');
  }

  /** The files the backend took, with what is said of them. */
  files() {
    return this.view.world('attachments');
  }

  /** One of them, once the backend took it: a little after it was asked to. */
  async file(index) {
    await eventually(async () => (await this.files()).length > index, true, `file ${index} taken`);
    return (await this.files())[index];
  }

  /** The contents of the messages without a file. */
  async texts() {
    return this.view.asked('timeline.send');
  }

  /** What the cards above the board say, line by line. */
  async waiting() {
    const texts = await this.cards.allInnerTexts();
    return texts.map((text) =>
      text
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '')
    );
  }
}

/** Runs a suite's checks as `mainViewSuite` does, each with the open composer. */
export const composerSuite = (define) =>
  mainViewSuite((check) =>
    define((name, options, run) =>
      check(name, { ...inAttic, ...options }, (view) => run(new Composer(view), view))
    )
  );
