// Every way a file leaves the client for the user's disk, through the
// browser's own downloads, with the bytes that arrive compared: the same
// steps in every view a browser shows (`DIRAC_VIEW`: the web client, a tab of
// a Dirac server, a tab of the desktop app; support/views.mjs).
//
// - a file of a message, small and of 40 MiB, in a room without encryption
//   and, sent from the page itself, in an encrypted one, and one whose name
//   has spaces, quotes, a percent sign and letters beyond ASCII;
// - a video's and a sound's Download button, plain and encrypted;
// - a picture: from its viewer's button and from the message's menu, plain
//   and encrypted, and from the viewer of a search result;
// - a PDF from its viewer, a profile picture from its viewer;
// - a file while the homeserver refuses for a moment, as an overloaded one's
//   proxy does, and one the homeserver does not have, of which the page says
//   so with the reason;
// - a file another message of which was deleted;
// - a picture on another site that lets no page read it, in the views served
//   by a Dirac server or the app, with DOWNLOADS_LINKED set to the https
//   address of a public one (the network is then needed);
// - the exported keys and the recovery key.
//
// A step that fails is listed and the others go on; the run then fails.
//
// Needs DIRAC_TEST_HOMESERVER, two DIRAC_TEST_ACCOUNTS and what the view needs
// (support/views.mjs). DOWNLOADS_PROXY_PORT gives the homeserver's proxy a
// port of its own, for a build that signs in to listed homeservers only.
// DOWNLOADS_ONLY names the steps to run, by a part of
// their names.

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { faultProxy } from './support/faultProxy.mjs';
import {
  device,
  eventually,
  goOnUnverified,
  keepLinkPreviewsOff,
  png,
} from './support/homeserver.mjs';
import { sealedFile } from './support/sealedPicture.mjs';
import { missingFor, openView, viewOfRun, watchPage } from './support/views.mjs';

const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
const view = viewOfRun();
const missing = missingFor(view);
if (!homeserver || accounts.length < 2 || missing.length > 0) {
  console.log(
    `skipped: DIRAC_TEST_HOMESERVER, two DIRAC_TEST_ACCOUNTS and ${
      missing.join(', ') || 'nothing else'
    } are not all set`
  );
  process.exit(0);
}
const only = process.env.DOWNLOADS_ONLY;
const PATIENCE = { timeout: 60_000 };

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const folder = await mkdtemp(join(tmpdir(), 'dirac-downloads-suite-'));

const me = await device(homeserver, accounts[0]);
const friend = await device(homeserver, accounts[1]);
// As large as the homeserver takes, up to 40 MiB.
const LARGE = Math.min(
  40 * 1024 * 1024,
  Math.floor(((await friend.uploadLimit()) ?? Infinity) * 0.9)
);
const picture = png(300, 'noise');
await friend.setAvatar(await friend.upload(picture));

// The client reaches the homeserver through a proxy that can refuse.
const front = await faultProxy(homeserver, {
  port: Number(process.env.DOWNLOADS_PROXY_PORT ?? 0),
});
const opened = await openView(view, { homeserver: front.url, account: accounts[0] }).catch(
  (error) => {
    console.log(`the homeserver was asked: ${JSON.stringify(front.log.slice(-20))}`);
    throw error;
  }
);
const { page, context, base } = opened;
console.log(`${view} at ${new URL(base).protocol}//`);
await goOnUnverified(page);
await keepLinkPreviewsOff(page);
const { refused, errors } = await watchPage(context, page);
/** What the page's origin answered with a failure, for the report. */
const answers = [];
context.on('response', (response) => {
  if (response.status() >= 400) {
    answers.push(`${response.status()} ${response.url().slice(0, 160)}`);
  }
});

const timeline = page.getByTestId('timeline');
/** @type {(text: string) => import('playwright-core').Locator} */
const message = (text) => timeline.locator('[data-item-id]').filter({ hasText: text }).last();

/** What the browser saved: it may run on another machine than the suite. */
const savedBytes = async (download) => {
  const path = join(folder, randomBytes(8).toString('hex'));
  await download.saveAs(path);
  return readFile(path);
};

/** Presses `button` and checks what the browser saved. */
const saves = async (button, bytes, name) => {
  const [download] = await Promise.all([
    page.waitForEvent('download', PATIENCE),
    button.click(PATIENCE),
  ]);
  const failure = await download.failure();
  if (failure) {
    // The answer the browser was given, asked for again by the page.
    const answer = await page
      .evaluate(async (url) => {
        const response = await fetch(url);
        const text = response.ok ? '' : await response.text();
        await response.body?.cancel().catch(() => undefined);
        return `${response.status} ${text.slice(0, 300)}`;
      }, download.url())
      .catch((error) => String(error));
    assert.fail(`the browser says ${failure}; the address answers ${answer}`);
  }
  const saved = await savedBytes(download);
  assert.equal(saved.length, bytes.length, `the size of ${download.suggestedFilename()}`);
  assert.equal(hash(saved), hash(bytes), `the bytes of ${download.suggestedFilename()}`);
  if (name instanceof RegExp) assert.match(download.suggestedFilename(), name);
  else assert.equal(download.suggestedFilename(), name);
};

/** @type {string[]} */
const failures = [];
const step = async (name, what) => {
  if (only && !name.includes(only)) return;
  const started = Date.now();
  try {
    await what();
    console.log(`PASS ${view}: ${name} (${Date.now() - started} ms)`);
  } catch (error) {
    failures.push(name);
    console.log(`FAIL ${view}: ${name}: ${error.message}`);
    await page.keyboard.press('Escape').catch(() => undefined);
  }
};

const openRoom = async (roomId, name) => {
  await page.goto(`${base}/#/home/${encodeURIComponent(roomId)}/`);
  await page.getByTestId('room-title').getByText(name, { exact: true }).waitFor(PATIENCE);
};

const main = async () => {
  const plain = await me.createRoom({ name: 'Files', preset: 'public_chat' });
  await friend.join(plain);
  const sealed = await me.createRoom({
    name: 'Sealed files',
    preset: 'private_chat',
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });

  /** Sends a file as `friend`, plain or with its own key. */
  const send = async (msgtype, body, mimetype, bytes, encrypted, info = {}) => {
    const content = encrypted
      ? { file: await sealedFile(friend, bytes) }
      : { url: await friend.upload(bytes, mimetype) };
    await friend.sendEvent(plain, 'm.room.message', {
      msgtype,
      body,
      filename: body,
      info: { mimetype, size: bytes.length, ...info },
      ...content,
    });
  };
  const downloadOf = (name) => message(name).getByRole('button', { name: /^Download \(/ });

  await openRoom(plain, 'Files');

  const small = randomBytes(3_000);
  await step('a small file', async () => {
    await send('m.file', 'small.bin', 'application/octet-stream', small, false);
    await saves(downloadOf('small.bin'), small, 'small.bin');
  });
  await step('a small file saved a second time', () =>
    saves(downloadOf('small.bin'), small, 'small.bin')
  );
  const large = randomBytes(LARGE);
  await step('a large file', async () => {
    await send('m.file', 'large.bin', 'application/octet-stream', large, false);
    await saves(downloadOf('large.bin'), large, 'large.bin');
  });
  await step('a small file with its own key', async () => {
    await send('m.file', 'keyed.bin', 'application/octet-stream', small, true);
    await saves(downloadOf('keyed.bin'), small, 'keyed.bin');
  });
  await step('a large file with its own key', async () => {
    await send('m.file', 'keyed-large.bin', 'application/octet-stream', large, true);
    await saves(downloadOf('keyed-large.bin'), large, 'keyed-large.bin');
  });
  await step('a file with an awkward name', async () => {
    const name = `Übersicht 100% "naïve"; 計画 #1.txt`;
    const text = Buffer.from('A plan.\n');
    await send('m.file', name, 'text/plain', text, false);
    await saves(downloadOf('Übersicht'), text, name.replaceAll('"', '_'));
  });
  // As a proxy in front of an overloaded homeserver refuses, for seconds.
  const downloads = '/media/(v3|v1)/download/|/client/v1/media/download/';
  for (const [refusal, faults] of /** @type {const} */ ([
    ['overloaded', { overloadShare: 1 }],
    ['down', { unavailableShare: 1 }],
  ])) {
    // eslint-disable-next-line no-await-in-loop
    await step(`a file while the homeserver is ${refusal} for a moment`, async () => {
      const name = `patient-${refusal}.bin`;
      const bytes = randomBytes(5_000);
      await send('m.file', name, 'application/octet-stream', bytes, false);
      await message(name).waitFor(PATIENCE);
      front.faults = { ...faults, paths: downloads };
      const over = setTimeout(() => {
        front.faults = {};
      }, 4_000);
      try {
        await saves(downloadOf(name), bytes, name);
        const refused = front.log.filter(
          ({ fault, path }) => path.includes('/download/') && fault
        ).length;
        assert.ok(refused > 0, 'the homeserver refused nothing');
      } finally {
        clearTimeout(over);
        front.faults = {};
      }
    });
  }
  await step('a file the homeserver does not have', async () => {
    const [, server] = me.userId.split(/:(.*)/s);
    await friend.sendEvent(plain, 'm.room.message', {
      msgtype: 'm.file',
      body: 'lost.bin',
      url: `mxc://${server}/neverUploadedAtAll`,
      info: { mimetype: 'application/octet-stream', size: 10 },
    });
    // The page says it, with the reason: a browser's own words for it name
    // neither the file's homeserver nor what to do.
    let started = false;
    const starts = () => {
      started = true;
    };
    page.on('download', starts);
    await downloadOf('lost.bin').click(PATIENCE);
    await page.getByText(/^Failed to download lost\.bin: ./).waitFor(PATIENCE);
    page.off('download', starts);
    assert.equal(started, false, 'the browser was given a download that fails');
    await page.getByRole('button', { name: 'Dismiss' }).click(PATIENCE);
  });
  await step('an empty file', async () => {
    await send('m.file', 'nothing.log', 'text/plain', Buffer.alloc(0), false);
    await saves(downloadOf('nothing.log'), Buffer.alloc(0), 'nothing.log');
  });

  // The same file in two messages, as a forward sends it, and one of them
  // deleted: the other still has it, whichever button asks.
  for (const [kind, msgtype, type, button] of /** @type {const} */ ([
    ['file', 'm.file', 'application/octet-stream', /^Download \(/],
    ['sound', 'm.audio', 'audio/ogg', 'Download'],
    ['picture', 'm.image', 'image/png', undefined],
  ])) {
    // eslint-disable-next-line no-await-in-loop
    await step(`a ${kind} of which another message was deleted`, async () => {
      const bytes = kind === 'picture' ? png(500, 'noise') : randomBytes(20_000);
      const url = await friend.upload(bytes, type);
      const sendAs = (body) =>
        friend.sendEvent(plain, 'm.room.message', {
          msgtype,
          body,
          filename: body,
          url,
          info: { mimetype: type, size: bytes.length, w: 500, h: 500 },
        });
      const first = await sendAs(`first-${kind}`);
      await sendAs(`second-${kind}`);
      const shown = (body) =>
        kind === 'picture' ? timeline.locator(`img[alt="${body}"]`).last() : message(body);
      await shown(`second-${kind}`).waitFor(PATIENCE);
      await shown(`first-${kind}`).waitFor(PATIENCE);
      await friend.redact(plain, first);
      await shown(`first-${kind}`).waitFor({ state: 'detached', ...PATIENCE });
      if (kind === 'picture') {
        await shown(`second-${kind}`).click({ button: 'right', ...PATIENCE });
        await saves(page.getByRole('button', { name: 'Download Image' }), bytes, /^second-picture/);
      } else {
        await saves(
          shown(`second-${kind}`).getByRole('button', { name: button, exact: true }),
          bytes,
          /^second-/
        );
      }
    });
  }

  const clip = randomBytes(2 * 1024 * 1024);
  for (const [kind, msgtype, type, info] of /** @type {const} */ ([
    ['video', 'm.video', 'video/webm', { w: 160, h: 120, duration: 1000 }],
    ['sound', 'm.audio', 'audio/ogg', { duration: 1000 }],
  ])) {
    for (const encrypted of [false, true]) {
      // Not `video.webm`: such a name says nothing, so the client makes its own.
      const name = `${encrypted ? 'keyed' : 'plain'}-${kind}.${type.split('/')[1]}`;
      // eslint-disable-next-line no-await-in-loop
      await step(`a ${kind}${encrypted ? ' with its own key' : ''}`, async () => {
        await send(msgtype, name, type, clip, encrypted, info);
        const item = message(name);
        await item.waitFor(PATIENCE);
        await saves(item.getByRole('button', { name: 'Download', exact: true }), clip, name);
      });
    }
  }

  // Wide, the viewer's button is a chip; on a phone's width an icon.
  const viewerDownload = () =>
    page
      .getByRole('button', { name: 'Download image' })
      .or(page.getByRole('button', { name: 'Download', exact: true }))
      .last();
  const closeViewer = async () => {
    await page.getByRole('button', { name: 'Close image viewer' }).first().click(PATIENCE);
    await page.getByRole('button', { name: 'Close image viewer' }).waitFor({
      state: 'detached',
      ...PATIENCE,
    });
  };
  /** Opens the viewer of the picture `img` shows, saves it there, closes it. */
  const savesFromViewer = async (img, bytes, name) => {
    await eventually(
      () => img.evaluate((shown) => shown.complete && shown.naturalWidth > 0).catch(() => false),
      PATIENCE
    );
    await img.click(PATIENCE);
    await page.getByRole('button', { name: 'Close image viewer' }).first().waitFor(PATIENCE);
    try {
      await saves(viewerDownload(), bytes, name);
    } finally {
      await closeViewer();
    }
  };
  for (const encrypted of [false, true]) {
    const name = encrypted ? 'keyed-garden.png' : 'garden.png';
    const bytes = png(900, 'noise');
    const kind = encrypted ? ' with its own key' : '';
    /* eslint-disable no-await-in-loop */
    await step(`a picture${kind} from its viewer`, async () => {
      await send('m.image', name, 'image/png', bytes, encrypted, { w: 900, h: 900 });
      await friend.send(plain, `that was ${name}`);
      await message(`that was ${name}`).waitFor(PATIENCE);
      const img = timeline.locator(`img[alt="${name}"]`).last();
      await savesFromViewer(img, bytes, name);
    });
    await step(`a picture${kind} from its message's menu`, async () => {
      const img = timeline.locator(`img[alt="${name}"]`).last();
      await img.click({ button: 'right', ...PATIENCE });
      await saves(page.getByRole('button', { name: 'Download Image' }), bytes, name);
    });
    /* eslint-enable no-await-in-loop */
  }

  await step('a PDF from its viewer', async () => {
    const pdf = onePage();
    await send('m.file', 'paper.pdf', 'application/pdf', pdf, false);
    await message('paper.pdf').getByRole('button', { name: 'Open PDF' }).click(PATIENCE);
    // The buttons of the messages under it show an icon alone.
    const viewer = page
      .getByRole('button', { name: 'Download', exact: true })
      .filter({ hasText: 'Download' });
    await saves(viewer, pdf, 'paper.pdf');
    await page.keyboard.press('Escape');
  });

  await step('a picture from the viewer of a search result', async () => {
    const name = 'lighthouse.png';
    const bytes = png(700, 'noise');
    await send('m.image', name, 'image/png', bytes, false, { w: 700, h: 700 });
    const bar = page.getByRole('textbox', { name: 'Search messages' }).first();
    const found = page.getByTestId('search-column').getByTestId('search-result').first();
    // The homeserver indexes in a moment: asked again meanwhile.
    await eventually(async () => {
      await bar.click();
      await bar.fill(name);
      await bar.press('Enter');
      await page.waitForTimeout(1_500);
      return (await found.locator(`img[alt="${name}"]`).count()) > 0;
    }, PATIENCE);
    await savesFromViewer(found.locator(`img[alt="${name}"]`).first(), bytes, name);
    await openRoom(plain, 'Files');
  });

  await step('a profile picture from its viewer', async () => {
    // A message after someone else's shows who sent it.
    await me.send(plain, 'who is that?');
    await friend.send(plain, 'it is me');
    await message('it is me').waitFor(PATIENCE);
    await timeline
      .locator(`button[data-user-id="${friend.userId}"]`)
      .filter({ has: page.locator('img') })
      .first()
      .click(PATIENCE);
    const profile = page.getByTestId('user-profile');
    await profile.locator(`button:has(img[alt="${friend.userId}"])`).click(PATIENCE);
    await page.getByRole('button', { name: 'Close image viewer' }).first().waitFor(PATIENCE);
    try {
      await saves(viewerDownload(), picture, /\.png$/);
    } finally {
      await closeViewer();
      await page.keyboard.press('Escape');
    }
  });

  if (process.env.DOWNLOADS_LINKED && view !== 'web') {
    await step('a linked picture its website keeps to itself', async () => {
      const url = process.env.DOWNLOADS_LINKED;
      const bytes = Buffer.from(await (await fetch(url)).arrayBuffer());
      const [download, type] = await Promise.all([
        page.waitForEvent('download', PATIENCE),
        page.evaluate(async (linked) => {
          const address = `/_dirac/linked?url=${encodeURIComponent(linked)}`;
          const answer = await fetch(`${address}&prepare=suite`);
          if (!answer.ok) throw new Error(`${answer.status} ${await answer.text()}`);
          const link = document.createElement('a');
          link.href = `${address}&download=linked.png&prepared=suite`;
          link.download = 'linked.png';
          link.click();
          return answer.headers.get('dirac-type');
        }, url),
      ]);
      assert.match(type ?? '', /^image\//);
      assert.equal(hash(await savedBytes(download)), hash(bytes));
    });
  }

  await openRoom(sealed, 'Sealed files');
  /** Attaches a file to a message of the page's own. */
  const attach = async (name, bytes) => {
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Attach' }).click(PATIENCE);
    // Playwright takes no buffer over 50 MiB.
    await (await chooser).setFiles({ name, mimeType: 'application/octet-stream', buffer: bytes });
    await page.getByText(name).first().waitFor(PATIENCE);
    await page.locator('[data-editable-name="RoomInput"]').click();
    await page.keyboard.press('Enter');
    await message(name).waitFor(PATIENCE);
    await message(name)
      .locator('[data-upload-state]')
      .waitFor({ state: 'detached', timeout: 180_000 });
    await eventually(
      async () => (await me.latest(sealed, 5)).some((event) => event.type === 'm.room.encrypted'),
      PATIENCE
    );
  };
  await step('a small file in an encrypted room', async () => {
    await attach('sealed.bin', small);
    await saves(downloadOf('sealed.bin'), small, 'sealed.bin');
  });
  await step('a large file in an encrypted room', async () => {
    await attach('sealed-large.bin', large);
    await saves(downloadOf('sealed-large.bin'), large, 'sealed-large.bin');
  });

  /** Presses `button` and answers the text the browser saved as `name`. */
  const savesText = async (button, name) => {
    const [download] = await Promise.all([
      page.waitForEvent('download', PATIENCE),
      button.click(PATIENCE),
    ]);
    assert.equal(await download.failure(), null);
    assert.equal(download.suggestedFilename(), name);
    return (await savedBytes(download)).toString('utf8');
  };
  await step('the exported keys', async () => {
    await page.getByTestId('account-tab').click(PATIENCE);
    await page.getByRole('button', { name: 'Devices', exact: true }).click(PATIENCE);
    const keys = page.getByTestId('local-backup');
    await keys.getByRole('button', { name: 'Expand' }).click(PATIENCE);
    await keys.locator('input[name="passwordInput"]').fill('a password for the file');
    await keys.locator('input[name="confirmPasswordInput"]').fill('a password for the file');
    const exported = await savesText(
      keys.getByRole('button', { name: 'Export', exact: true }),
      'dirac-keys.txt'
    );
    assert.ok(exported.startsWith('-----BEGIN MEGOLM SESSION DATA-----'));
    assert.ok(exported.trimEnd().endsWith('-----END MEGOLM SESSION DATA-----'));
    await page.goto(`${base}/#/home/`);
    await page.reload();
  });
  await step('the recovery key', async () => {
    await page.locator('[data-testid="recovery-tab"][data-need="setup"]').click(PATIENCE);
    const setup = page.getByTestId('recovery-dialog');
    await setup.getByRole('button', { name: 'Continue' }).click(PATIENCE);
    await setup.getByTestId('recovery-key').waitFor(PATIENCE);
    const saved = await savesText(
      setup.getByRole('button', { name: 'Download', exact: true }),
      'recovery-key.txt'
    );
    await setup.getByText('Show', { exact: true }).click();
    assert.equal(saved.trim(), (await setup.getByTestId('recovery-key').innerText()).trim());
    await setup.getByRole('button', { name: 'I Have Saved It' }).click(PATIENCE);
  });
};

/** A PDF of one empty page. */
function onePage() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>',
  ];
  let text = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const at = text.length;
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const table = text.length;
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach((at) => {
    text += `${String(at).padStart(10, '0')} 00000 n \n`;
  });
  text += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`;
  return Buffer.from(text);
}

let failed;
try {
  await main();
} catch (error) {
  failed = error;
}
if (failed || failures.length > 0) {
  const shots = process.env.DOWNLOADS_SCREENSHOTS;
  if (shots) await page.screenshot({ path: `${shots}/failed-${view}.png` }).catch(() => undefined);
  console.log(`refused by the policy: ${refused.join('\n') || 'nothing'}`);
  console.log(`answers: ${answers.slice(-20).join('\n')}`);
  console.log(`errors: ${errors.slice(-20).join('\n')}`);
  console.log(opened.tail());
}
await opened.close();
front.close();
await rm(folder, { recursive: true, force: true });
if (failed) throw failed;
assert.deepEqual(failures, [], `${failures.length} downloads failed in ${view}`);
console.log(JSON.stringify({ view, downloads: 'passed' }));
process.exit(0);
