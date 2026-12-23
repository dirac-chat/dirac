// PDFs in messages, opened and read in the whole app on the mock backend: the
// pages, the zoom, saving, closing, and files that are long, large, locked,
// damaged or gone. The files are made in `support/mediaFiles.mjs`.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import {
  mediaServer,
  message,
  mxc,
  pdf,
  rowOf,
  say,
  servePdfReader,
} from './support/mediaFiles.mjs';

const at = '/home/!harbor:example.org';
const TIDES = 'High tide is at noon';

/** Puts a PDF into the room and gives its row's buttons and the reader. */
const pdfIn = async (view, server, name, file, info = {}) => {
  if (file) server.has(name, file, 'application/pdf');
  await say(
    view,
    message(name, {
      msgtype: 'm.file',
      body: `${name}.pdf`,
      url: mxc(name),
      info: { mimetype: 'application/pdf', ...info },
    })
  );
  const { page, over } = view;
  const button = (label) => over.getByRole('button', { name: label, exact: true });
  return {
    open: rowOf(view, name).getByRole('button', { name: 'Open PDF', exact: true }),
    close: button('Close'),
    next: button('Next'),
    previous: button('Previous'),
    button,
    sheet: over.locator('canvas'),
    /** Goes to the page typed. */
    jump: async (from, to) => {
      await button(from).click();
      const field = page.getByRole('spinbutton', { name: 'Page Number' });
      await field.fill(to);
      await field.press('Enter');
    },
  };
};

/** The size of the page shown, and how many pixels it is drawn with. */
const drawn = (sheet) =>
  sheet.evaluateAll((all) =>
    all.map((one) => {
      const { width, height } = one.getBoundingClientRect();
      return { width, height, pixels: [one.width, one.height] };
    })
  );

const opened = async (view) => {
  const server = await mediaServer(view.page);
  await servePdfReader(view.page);
  await view.message(TIDES).waitFor();
  return server;
};

await mainViewSuite((check) => {
  check('reading a PDF, saving and closing it', { at }, async (view) => {
    const { page } = view;
    const server = await opened(view);
    const file = pdf(3);
    const { open, close, next, previous, button, sheet } = await pdfIn(view, server, 'plan', file);
    const place = await open.boundingBox();
    assert.deepEqual(server.asked, [], 'nothing is loaded before it is opened');
    await open.click();
    await sheet.waitFor();
    await button('1/3').waitFor();
    assert.equal(await previous.getAttribute('aria-disabled'), 'true');
    await next.click();
    await next.click();
    await button('3/3').waitFor();
    assert.equal(await next.getAttribute('aria-disabled'), 'true');
    // The zoom is kept from page to page.
    await button('Zoom Out').click();
    await previous.click();
    await button('2/3').waitFor();
    await eventually(
      async () => (await drawn(sheet)).map(({ width }) => Math.round(width)),
      [Math.round(612 * 0.8)]
    );
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      button('Download').click(),
    ]);
    assert.equal(download.suggestedFilename(), 'plan.pdf');
    const chunks = [];
    for await (const chunk of await download.createReadStream()) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).equals(file), true);
    for (const leave of [
      () => close.click(),
      () => page.keyboard.press('Escape'),
      () => page.mouse.click(20, 400),
    ]) {
      await leave();
      await sheet.waitFor({ state: 'detached' });
      assert.deepEqual(await open.boundingBox(), place);
      // It opens again without being loaded again, at its first page.
      await open.click();
      await button('1/3').waitFor();
    }
    assert.equal(server.asked.length, 1);
  });

  check('a file that is gone, or no PDF', { at }, async (view) => {
    const server = await opened(view);
    const gone = await pdfIn(view, server, 'gone');
    await gone.open.click();
    // Once it is known: what it says is what one points at then.
    await eventually(() => gone.open.isEnabled(), true);
    await view.pointAt(gone.open);
    await view.over.getByText('Failed to load file!').waitFor();
    server.has('gone', pdf(1), 'application/pdf');
    await gone.open.click();
    await gone.sheet.waitFor();
    await gone.close.click();
    const words = await pdfIn(view, server, 'words', Buffer.from('These are only words.'));
    await words.open.click();
    await view.over.getByText('Failed to load PDF').waitFor();
    await words.button('Retry').click();
    await view.over.getByText('Failed to load PDF').waitFor();
    assert.equal(await words.button('Download').count(), 1, 'it can still be saved');
  });

  check('going to a page by its number', { at }, async (view) => {
    const server = await opened(view);
    const { open, button, jump, sheet } = await pdfIn(view, server, 'long', pdf(300));
    await open.click();
    await sheet.waitFor();
    await jump('1/300', '120');
    await button('120/300').waitFor();
    // No page of that number, or no number: the page stays, and the field
    // waits for another one.
    await jump('120/300', '999');
    const field = view.page.getByRole('spinbutton', { name: 'Page Number' });
    for (const wrong of ['0', '', '300']) {
      assert.equal(await button('120/300').count(), 1, `before ${wrong}`);
      await field.fill(wrong);
      await field.press('Enter');
      await view.page.waitForTimeout(60);
    }
    await button('300/300').waitFor();
    assert.equal(await field.count(), 0);
  });

  check('a page that cannot be drawn says so', { at }, async (view) => {
    const server = await opened(view);
    const file = pdf(3, { damaged: 2 });
    const { open, next, previous, button, sheet } = await pdfIn(view, server, 'hurt', file);
    await open.click();
    await sheet.waitFor();
    await next.click();
    await view.over.getByText('This page could not be shown.').waitFor();
    // The reader counts no page behind the damaged one.
    await button('2/2').waitFor();
    assert.equal(await sheet.count(), 0, 'not the page before under its number');
    await previous.click();
    await sheet.waitFor();
    assert.equal(await view.over.getByText('This page could not be shown.').count(), 0);
  });

  check('a locked PDF says that it needs a password', { at }, async (view) => {
    const server = await opened(view);
    const { open, button } = await pdfIn(view, server, 'secret', pdf(1, { locked: true }));
    await open.click();
    await view.over
      .getByText('This PDF is locked with a password. Download it to open it.')
      .waitFor();
    assert.equal(await button('Retry').count(), 0, 'trying again would change nothing');
    assert.equal(await button('Download').count(), 1);
  });

  check(
    'pages are as sharp as the screen, within what can be drawn',
    { at, screen: { deviceScaleFactor: 2 } },
    async (view) => {
      const server = await opened(view);
      const usual = await pdfIn(view, server, 'usual', pdf(1));
      await usual.open.click();
      await usual.sheet.waitFor();
      assert.deepEqual(await drawn(usual.sheet), [
        { width: 612, height: 792, pixels: [1224, 1584] },
      ]);
      await usual.button('Zoom In').click();
      await usual.button('120%').waitFor();
      await eventually(
        async () => (await drawn(usual.sheet)).map(({ width }) => Math.round(width)),
        [734]
      );
      await usual.close.click();

      // As large as a PDF's page can be.
      const file = pdf(1, { width: 14_400, height: 14_400 });
      const plan = await pdfIn(view, server, 'plan', file);
      await plan.open.click();
      await plan.sheet.waitFor();
      const [{ width, pixels }] = await drawn(plan.sheet);
      assert.equal(width, 14_400);
      assert.ok(pixels[0] * pixels[1] <= 4096 * 4096, `${pixels}`);
    }
  );
});
