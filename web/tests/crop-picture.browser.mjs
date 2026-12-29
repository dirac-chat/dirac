// The square that is cut out of a picture before it is uploaded, in every
// place that asks for one: a new space or room, one's own profile, and the
// settings of a room and a space. What would go to the homeserver is read
// back and looked at. The icon of a role and the picture of a pack show whole,
// whatever their shape, and are taken whole.
//
// PREFERENCES_ONLY and PREFERENCES_SHOTS as in `support/preferencesSuite.mjs`.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { drawnPicture } from './support/drawnPicture.mjs';
import { MOVING_WEBP, movingGif, movingPng } from './support/movingPictures.mjs';
import { preferencesSuite } from './support/preferencesSuite.mjs';
import { fingerOn, inChromium } from './support/touch.mjs';
import { takeCut } from './support/takeCut.mjs';

const { asked, blank, check, chooseFiles, eventually, open, origin, run, shoot, unevenButtons } =
  await preferencesSuite('CROP_PICTURE');

const RED = [220, 40, 40];
const BLUE = [40, 60, 220];
const GREEN = [40, 170, 80];
const CLEAR = [0, 0, 0, 0];
const file = (buffer, mimeType = 'image/png', name = 'picture') => ({ name, mimeType, buffer });
/** Red but for its right third: of the square in its middle a quarter is blue. */
const wide = file(drawnPicture(600, 400, (x) => (x < 2 / 3 ? RED : BLUE)));
/** Red above, green in the middle, blue below. */
const tall = file(
  drawnPicture(300, 900, (_, y) => {
    if (y < 1 / 3) return RED;
    return y < 2 / 3 ? GREEN : BLUE;
  })
);
const square = file(drawnPicture(90, 90, (x) => (x < 0.5 ? RED : BLUE)));
const frames = { colors: [RED, BLUE], width: 90, height: 60 };
const MOVING = {
  gif: file(movingGif(frames), 'image/gif'),
  webp: file(MOVING_WEBP, 'image/webp'),
  png: file(movingPng(frames)),
};
const TURNED = file(
  await readFile(new URL('./fixtures/pack-media/rotated.jpg', import.meta.url)),
  'image/jpeg'
);

const boxIn = (page) => page.getByTestId('picture-box');
const stageIn = (page) => page.getByTestId('picture-stage');
const inBox = (page, name) => boxIn(page).getByRole('button', { name, exact: true });
const gone = (page) => boxIn(page).waitFor({ state: 'detached' });
/** Waits until the picture that was chosen is there to be moved. */
const opened = async (page) => {
  await stageIn(page).locator('> img').waitFor();
  await page.waitForTimeout(400);
};
const focused = (page) => stageIn(page).evaluate((one) => one === document.activeElement);

/** What was handed over to upload, in order. */
const uploads = async (page) =>
  (await page.evaluate(() => window.mockBackend.staged())).map((bytes) => Buffer.from(bytes));
const lastUpload = async (page) => {
  await eventually(async () => (await uploads(page)).length > 0, true, 'something is uploaded');
  return (await uploads(page)).at(-1);
};
/** The size of a picture, and its pixels at points given in parts of it. */
const look = (page, buffer, points) =>
  page.evaluate(
    async ([bytes, at]) => {
      const image = new Image();
      image.src = URL.createObjectURL(new Blob([new Uint8Array(bytes)]));
      await image.decode();
      const { naturalWidth: width, naturalHeight: height } = image;
      const canvas = Object.assign(document.createElement('canvas'), { width, height });
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      return {
        size: [width, height],
        pixels: at.map(([x, y]) =>
          Array.from(context.getImageData(Math.floor(x * width), Math.floor(y * height), 1, 1).data)
        ),
      };
    },
    [Array.from(buffer), points]
  );
const isColor = (pixel, color, what) =>
  assert.ok(
    color.every((part, index) => Math.abs(part - pixel[index]) < 40),
    `${what}: ${pixel}, not ${color}`
  );
const CORNERS = [
  [0.03, 0.03],
  [0.97, 0.03],
  [0.03, 0.97],
  [0.97, 0.97],
];

/** Fingers on the page, which hold what they come down on where no real ones can be had. */
const fingers = async (page) => {
  if (!inChromium(page)) {
    await page.evaluate(() => {
      Element.prototype.setPointerCapture = () => undefined;
    });
  }
  return fingerOn(page);
};
/** Moves the picture, with the mouse or in a touch view with a finger. */
const drag = async (view, page, right, down) => {
  const { x, y, width, height } = await stageIn(page).boundingBox();
  const from = [x + width / 2, y + height / 2];
  const to = [1, 2, 3, 4].map((step) => [
    from[0] + (right * step) / 4,
    from[1] + (down * step) / 4,
  ]);
  if (view === 'wide') {
    await page.mouse.move(...from);
    await page.mouse.down();
    for (const at of to) await page.mouse.move(...at);
    await page.mouse.up();
    return;
  }
  const touch = await fingers(page);
  await touch('touchStart', from);
  for (const at of to) await touch('touchMove', at);
  await touch('touchEnd');
};

const finish = async ({ page, context, problems }) => {
  const unhandled = await page.evaluate(() => window.mockBackend.unhandled());
  await context.close();
  assert.deepEqual(problems, [], 'errors on the page');
  assert.deepEqual(unhandled, [], 'asked the backend for something unknown');
};

/** The box that makes a room or a space, with a name typed. */
const creating = async (view, kind = 'space', options = {}) => {
  const at = await blank(view, options);
  const { page } = at;
  await page.goto(`${origin}/tests/space-rooms.html?admin=1&#/home/start/`);
  await page
    .getByTestId('start')
    .getByRole('button', { name: `New ${kind}`, exact: true })
    .click();
  const form = page.locator(`form[data-create="${kind}"]`);
  const name = form.getByLabel('Name', { exact: true });
  await name.fill('Quiet Cove');
  return {
    ...at,
    form,
    name,
    choose: (chosen) =>
      chooseFiles(page, form.getByRole('button', { name: /^(Add a|Change the) picture$/ }), chosen),
    shown: () =>
      form
        .getByRole('button', { name: 'Change the picture', exact: true })
        .locator('img')
        .getAttribute('src'),
    create: async () => {
      await form.locator('button[type=submit]').click();
      await form.waitFor({ state: 'detached' });
    },
    done: () => finish(at),
  };
};

const settingsOf = (room) => `settings=overview&settingsRoom=${encodeURIComponent(room)}`;
/** The places in the settings, with the button of each and what is called once it is uploaded. */
const PLACES = {
  'one’s own profile': {
    at: 'settings=account',
    button: 'Change the picture of Mika Arai',
    kept: 'profile.setAvatar',
  },
  'a room': {
    at: settingsOf('!astro:harbor.example'),
    button: 'Change the picture of the room',
    kept: 'room.setState',
  },
  'a space': {
    at: settingsOf('!sky:harbor.example'),
    button: 'Change the picture of the space',
    kept: 'room.setState',
  },
};
const settingsAt = async (view, name = 'one’s own profile') => {
  const { at, button, kept } = PLACES[name];
  const one = await open(view, { at });
  return {
    ...one,
    choose: (chosen) =>
      chooseFiles(
        one.page,
        one.settings.getByRole('button', { name: button, exact: true }),
        chosen
      ),
    kept: async () => (await asked(one.page, kept)).length,
  };
};

/** That the frame is a square as rounded as the pictures are, and nothing sticks out of the window. */
const looksRight = async (page) => {
  const frame = page.getByTestId('picture-frame');
  const { width, height } = await frame.boundingBox();
  assert.ok(Math.abs(width - height) < 1, `the frame is ${width} by ${height}`);
  assert.ok(width > 90, `the frame is ${width} wide`);
  assert.equal(await frame.evaluate((one) => getComputedStyle(one).borderRadius), '25%');
  assert.deepEqual(await unevenButtons(page), []);
  await boxIn(page).getByRole('heading', { name: 'Crop picture', exact: true }).waitFor();
  await boxIn(page)
    .getByRole('group', {
      name: 'Picture. Use the arrow keys to move it, plus to zoom in, and minus to zoom out.',
      exact: true,
    })
    .waitFor();
  const { innerWidth, innerHeight } = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
  }));
  for (const part of [stageIn(page), inBox(page, 'Cancel'), inBox(page, 'Use picture')]) {
    const one = await part.boundingBox();
    assert.ok(one.x >= 0 && one.x + one.width <= innerWidth + 0.5, 'beside the window');
    assert.ok(one.y >= 0 && one.y + one.height <= innerHeight + 0.5, 'below the window');
  }
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    0
  );
};

['space', 'room'].forEach((kind) =>
  check(`a new ${kind}: the part in the frame is uploaded, with the ${kind}`, async (view) => {
    const at = await creating(view, kind);
    const { page, form, name } = at;
    await at.choose(wide);
    await opened(page);
    await looksRight(page);
    // On touch the focus is left alone, as in every dialog.
    if (view === 'wide') assert.equal(await focused(page), true);
    await shoot(page, `new-${kind}-box`, view);
    // To its left end, and no further.
    await drag(view, page, 300, 0);
    await stageIn(page).press('Enter');
    await gone(page);
    assert.equal(await name.inputValue(), 'Quiet Cove');
    assert.equal(await form.count(), 1);
    if (view === 'wide') {
      // Who types on adds to the name, and does not write over it.
      await eventually(
        () => name.evaluate((field) => field === document.activeElement),
        true,
        'the focus is back'
      );
      await page.keyboard.type('s');
      assert.equal(await name.inputValue(), 'Quiet Coves');
    }
    await at.shown();
    assert.deepEqual(await uploads(page), [], 'choosing uploads nothing');
    await shoot(page, `new-${kind}-chosen`, view);
    await at.create();
    assert.equal((await asked(page, 'media.upload')).length, 1);
    const { size, pixels } = await look(page, await lastUpload(page), CORNERS);
    assert.deepEqual(size, [400, 400]);
    pixels.forEach((pixel) => isColor(pixel, RED, 'its left end'));
    await at.done();
  })
);

check('a new space: given up, the picture before and what was typed stay', async (view) => {
  const at = await creating(view);
  const { page, form, name } = at;
  await at.choose(wide);
  await opened(page);
  await page.keyboard.press('Escape');
  await gone(page);
  await form.getByRole('button', { name: 'Add a picture' }).waitFor();
  assert.equal(await name.inputValue(), 'Quiet Cove');

  await at.choose(square);
  await opened(page);
  await takeCut(page);
  const before = await at.shown();
  const waysOut = {
    Escape: () => page.keyboard.press('Escape'),
    Cancel: () => inBox(page, 'Cancel').click(),
    // The phone's own way back.
    ...(view === 'phone' && { Back: () => page.goBack() }),
  };
  for (const [way, leave] of Object.entries(waysOut)) {
    await at.choose(tall);
    await opened(page);
    await leave();
    await gone(page);
    await page.waitForTimeout(150);
    assert.equal(await at.shown(), before, `after ${way}`);
    assert.equal(await name.inputValue(), 'Quiet Cove', `after ${way}`);
  }
  // The next Escape is the form's own.
  await form.getByRole('button', { name: 'Change the picture' }).press('Escape');
  await form.waitFor({ state: 'detached' });
  assert.deepEqual(await uploads(page), []);
  await at.done();
});

Object.keys(PLACES).forEach((name) =>
  check(`${name}: the part in the frame is uploaded and kept`, async (view) => {
    const at = await settingsAt(view, name);
    const { page, choose, kept, done } = at;
    // Given up, nothing has happened.
    await choose(tall);
    await opened(page);
    await looksRight(page);
    if (name === 'one’s own profile') await shoot(page, 'own-profile-box', view);
    await page.keyboard.press('Escape');
    await gone(page);
    assert.equal(await at.settings.count(), 1, 'the settings stay');
    assert.deepEqual([(await uploads(page)).length, await kept()], [0, 0]);

    await choose(tall);
    await opened(page);
    // Down to its lower end, by the keys.
    for (let step = 0; step < 36; step += 1) await stageIn(page).press('ArrowUp');
    await takeCut(page);
    await eventually(kept, 1);
    const { size, pixels } = await look(page, await lastUpload(page), CORNERS);
    assert.deepEqual(size, [300, 300]);
    pixels.forEach((pixel) => isColor(pixel, BLUE, 'its lower end'));
    assert.equal((await asked(page, 'media.upload')).length, 1);
    await done();
  })
);

check(
  'a failure is tried again with the same cut, and a later one can be given up',
  async (view) => {
    const { page, row, choose, done } = await settingsAt(view);
    await page.evaluate(() =>
      window.preferences.world.refuse('profile.setAvatar', 'The homeserver is away')
    );
    await choose(wide);
    await takeCut(page);
    const again = row('picture').getByRole('button', { name: 'Try again', exact: true });
    await again.waitFor();
    await choose(tall);
    await opened(page);
    await inBox(page, 'Cancel').click();
    await gone(page);
    await again.click();
    await eventually(async () => (await asked(page, 'profile.setAvatar')).length, 2);
    await again.waitFor();
    assert.equal((await asked(page, 'media.upload')).length, 1);
    await done();
  }
);

check(
  'in a narrow window without touch Enter takes it at once',
  async (view) => {
    const at = await creating(view, 'space', { viewport: { width: 500, height: 800 } });
    await at.choose(wide);
    await opened(at.page);
    assert.equal(await focused(at.page), true);
    await at.page.keyboard.press('Enter');
    await gone(at.page);
    await at.shown();
    await at.done();
  },
  ['wide']
);

check(
  'the box is gone while the picture goes up, and that can be canceled',
  async (view) => {
    const { page, row, choose, kept, done } = await settingsAt(view);
    await page.evaluate(() =>
      window.preferences.world.backend
        .handle('media.upload', () => new Promise(() => undefined))
        .handle('media.cancelUpload', () => null)
    );
    await choose(wide);
    await takeCut(page);
    await row('picture').getByRole('status').getByText('Uploading…').waitFor();
    await row('picture').getByRole('button', { name: 'Cancel', exact: true }).click();
    await row('picture').getByRole('status').waitFor({ state: 'detached' });
    assert.equal(await kept(), 0);
    await done();
  },
  ['wide']
);

check('the wheel, the slider, the keys and two fingers bring it nearer', async (view) => {
  const { page, choose, done } = await settingsAt(view);
  await choose(wide);
  await opened(page);
  const zoom = boxIn(page).getByRole('slider', { name: 'Zoom' });
  const near = async () => Number(await zoom.inputValue());
  assert.equal(await near(), 0);
  await stageIn(page).press('+');
  assert.ok((await near()) > 0, 'the keys');
  await stageIn(page).press('-');
  assert.equal(await near(), 0);
  const { x, y, width, height } = await stageIn(page).boundingBox();
  const middle = [x + width / 2, y + height / 2];
  if (view === 'wide') {
    await page.mouse.move(...middle);
    await page.mouse.wheel(0, -300);
    await eventually(async () => (await near()) > 0.2, true, 'the wheel');
  } else {
    const touch = await fingers(page);
    const apart = (by) => [
      [middle[0] - by, middle[1]],
      [middle[0] + by, middle[1]],
    ];
    await touch('touchStart', ...apart(30));
    for (const by of [40, 50, 60]) await touch('touchMove', ...apart(by));
    await touch('touchEnd');
    await eventually(async () => (await near()) > 0.2, true, 'two fingers');
  }
  // At its nearest a quarter of the square is left, from the middle: all of it red.
  await zoom.fill('1');
  await zoom.press('Enter');
  await gone(page);
  const { size, pixels } = await look(page, await lastUpload(page), CORNERS);
  assert.deepEqual(size, [100, 100]);
  pixels.forEach((pixel) => isColor(pixel, RED, 'the middle'));
  await done();
});

check(
  'a moving picture that breaks off can be taken whole',
  async (view) => {
    const { page, choose, kept, done } = await settingsAt(view);
    // Every browser shows it, and none reads its last frame.
    const broken = MOVING_WEBP.subarray(0, MOVING_WEBP.length - 40);
    await choose(file(broken, 'image/webp'));
    await opened(page);
    await inBox(page, 'Use picture').click();
    await boxIn(page).getByRole('alert').getByText('Dirac can’t crop this animation.').waitFor();
    await takeCut(page);
    await eventually(kept, 1);
    assert.ok((await lastUpload(page)).equals(broken));
    await done();
  },
  ['wide']
);

Object.entries(MOVING).forEach(([kind, chosen]) =>
  check(
    `a moving ${kind} still moves, cut to a square`,
    async (view) => {
      const { page, choose, kept, done } = await settingsAt(view);
      await choose(chosen);
      await opened(page);
      await takeCut(page);
      await eventually(kept, 1);
      const bytes = await lastUpload(page);
      assert.equal(bytes.toString('latin1', 8, 12), 'WEBP');
      assert.equal(bytes.toString('latin1').split('ANMF').length - 1, 2, 'both frames');
      const side = kind === 'webp' ? 16 : 60;
      assert.deepEqual([bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1], [side, side]);
      await done();
    },
    ['wide', 'phone']
  )
);

/** Holds the drawing of a cut until `go` is called, which waits for what would follow it. */
const holdDrawing = async (page) => {
  const drawing = await page.evaluateHandle(() => {
    const { toBlob } = HTMLCanvasElement.prototype;
    const waiting = [];
    HTMLCanvasElement.prototype.toBlob = function later(done, ...how) {
      waiting.push(
        () =>
          new Promise((drawn) => {
            toBlob.call(
              this,
              (blob) => {
                done(blob);
                drawn(undefined);
              },
              ...how
            );
          })
      );
    };
    return {
      waiting,
      go: async () => {
        HTMLCanvasElement.prototype.toBlob = toBlob;
        await Promise.all(waiting.map((one) => one()));
      },
    };
  });
  return {
    held: () => eventually(() => drawing.evaluate(({ waiting }) => waiting.length), 1, 'it draws'),
    go: async () => {
      await drawing.evaluate(({ go }) => go());
      await page.waitForTimeout(1500);
    },
  };
};

const LEAVING = {
  Escape: (page) => page.keyboard.press('Escape'),
  Cancel: (page) => inBox(page, 'Cancel').click(),
  Back: (page) => page.goBack(),
};
Object.entries(LEAVING).forEach(([way, leave]) => {
  const views = way === 'Back' ? ['phone'] : ['wide', 'phone'];
  check(
    `${way} right after "Use picture" still takes nothing`,
    async (view) => {
      const at = await settingsAt(view);
      await at.choose(wide);
      await opened(at.page);
      const drawing = await holdDrawing(at.page);
      await inBox(at.page, 'Use picture').click();
      await drawing.held();
      await leave(at.page);
      await gone(at.page);
      await drawing.go();
      assert.deepEqual([(await uploads(at.page)).length, await at.kept()], [0, 0]);
      await at.done();

      const made = await creating(view);
      await made.choose(square);
      await opened(made.page);
      await takeCut(made.page);
      const before = await made.shown();
      await made.choose(wide);
      await opened(made.page);
      const other = await holdDrawing(made.page);
      await inBox(made.page, 'Use picture').click();
      await other.held();
      await leave(made.page);
      await gone(made.page);
      await other.go();
      assert.equal(await made.shown(), before);
      await made.done();
    },
    views
  );
});

check(
  'settings that are gone right after "Use picture" save nothing',
  async (view) => {
    const { page, settings, choose, kept, done } = await settingsAt(view);
    await choose(wide);
    await opened(page);
    const drawing = await holdDrawing(page);
    await inBox(page, 'Use picture').click();
    await drawing.held();
    await page.evaluate(() => {
      window.location.hash = window.location.hash.split('?')[0];
    });
    await settings.waitFor({ state: 'detached' });
    await gone(page);
    await drawing.go();
    assert.deepEqual([(await uploads(page)).length, await kept()], [0, 0]);
    await done();
  },
  ['wide', 'phone']
);

check(
  'a file from a second chooser begins anew',
  async (view) => {
    const at = await creating(view);
    const { page, form } = at;
    const choosers = [];
    page.on('filechooser', (one) => choosers.push(one));
    const add = form.getByRole('button', { name: 'Add a picture' });
    await add.click();
    await add.click();
    await eventually(() => choosers.length, 2);
    await choosers[0].setFiles(wide);
    await opened(page);
    await boxIn(page).getByRole('slider', { name: 'Zoom' }).fill('1');
    await choosers[1].setFiles(tall);
    await eventually(() => boxIn(page).getByRole('slider', { name: 'Zoom' }).inputValue(), '0');
    await opened(page);
    await takeCut(page);
    await at.create();
    const { size, pixels } = await look(page, await lastUpload(page), CORNERS);
    assert.deepEqual(size, [300, 300]);
    pixels.forEach((pixel) => isColor(pixel, GREEN, 'the middle of the second'));
    await at.done();
  },
  ['wide', 'phone']
);

['the picture', 'the button'].forEach((held) =>
  check(
    `Enter held down on ${held} does not send the form beneath`,
    async (view) => {
      const at = await creating(view);
      const { page, form } = at;
      await at.choose(wide);
      await opened(page);
      await (held === 'the button' ? inBox(page, 'Use picture') : stageIn(page)).focus();
      await page.keyboard.down('Enter');
      await gone(page);
      await eventually(
        () => at.name.evaluate((field) => field === document.activeElement),
        true,
        'the focus is back'
      );
      for (let times = 0; times < 4; times += 1) await page.keyboard.down('Enter');
      await page.waitForTimeout(200);
      assert.deepEqual(await asked(page, 'room.create'), []);
      assert.equal(await form.count(), 1);
      await page.keyboard.up('Enter');
      // Pressed anew it is the form's own.
      await page.keyboard.press('Enter');
      await form.waitFor({ state: 'detached' });
      assert.equal((await asked(page, 'room.create')).length, 1);
      await at.done();
    },
    ['wide']
  )
);

check(
  'a cut that came out too large says so for a banner, and else offers the whole',
  async (view) => {
    const { page, row, choose, kept, done } = await settingsAt(view);
    await page.evaluate(() => {
      const { postMessage } = Worker.prototype;
      Worker.prototype.postMessage = function answerMuch(job, ...rest) {
        if (!job?.tries) {
          postMessage.call(this, job, ...rest);
          return;
        }
        const bytes = new Uint8Array(11 * 1024 * 1024);
        const data = { t: 'done', bytes, width: 60, height: 60 };
        setTimeout(() => this.onmessage?.(new MessageEvent('message', { data })));
      };
    });
    await choose(MOVING.gif);
    await opened(page);
    await inBox(page, 'Use picture').click();
    const says = boxIn(page).getByRole('alert');
    await says.waitFor();
    assert.equal(await says.innerText(), 'Dirac can’t crop this animation.');
    await takeCut(page);
    await eventually(kept, 1);

    await chooseFiles(
      page,
      row('banner').getByRole('button', { name: 'Change the banner of Mika Arai' }),
      MOVING.gif
    );
    const banner = page.getByTestId('banner-box');
    await page.getByTestId('banner-stage').locator('> img').waitFor();
    // Nearer, it does not go up as it is.
    await banner.getByRole('slider', { name: 'Zoom' }).fill('0.5');
    await banner.getByRole('button', { name: 'Save', exact: true }).click();
    await banner.getByRole('alert').waitFor();
    assert.equal(
      await banner.getByRole('alert').innerText(),
      'This animation is too long. Choose a shorter one.'
    );
    await banner.getByRole('button', { name: 'Try again', exact: true }).waitFor();
    await done();
  },
  ['wide']
);

check(
  'a moving picture that cannot be cut can be taken whole',
  async (view) => {
    const { page, choose, kept, done } = await settingsAt(view);
    await page.evaluate(() => {
      const { postMessage } = Worker.prototype;
      Worker.prototype.postMessage = function refuse(job, ...rest) {
        // What asks for a cut names the ways to try.
        if (!job?.tries) {
          postMessage.call(this, job, ...rest);
          return;
        }
        const data = { t: 'failed', reason: 'Not here' };
        setTimeout(() => this.onmessage?.(new MessageEvent('message', { data })));
      };
    });
    await choose(MOVING.gif);
    await opened(page);
    const zoom = boxIn(page).getByRole('slider', { name: 'Zoom' });
    await zoom.fill('0.5');
    await inBox(page, 'Use picture').click();
    await boxIn(page).getByRole('alert').getByText('Dirac can’t crop this animation.').waitFor();
    assert.equal(await inBox(page, 'Try again').count(), 0);
    assert.equal(await zoom.inputValue(), '0', 'its middle shows');
    assert.equal(await zoom.isDisabled(), true);
    assert.deepEqual(await uploads(page), []);
    await shoot(page, 'taken-whole', view);
    await takeCut(page);
    await eventually(kept, 1);
    assert.deepEqual((await look(page, await lastUpload(page), [])).size, [90, 60]);
    await done();
  },
  ['wide', 'phone']
);

check(
  'what can be seen through stays so',
  async (view) => {
    const { page, choose, done } = await settingsAt(view);
    // A red disc in the middle of a wide picture with nothing around it.
    const made = await page.evaluate(() => {
      const canvas = Object.assign(document.createElement('canvas'), { width: 300, height: 200 });
      const context = canvas.getContext('2d');
      context.fillStyle = 'rgb(220 40 40)';
      context.arc(150, 100, 60, 0, 7);
      context.fill();
      return canvas.toDataURL('image/png').split(',')[1];
    });
    await choose(file(Buffer.from(made, 'base64')));
    await takeCut(page);
    const { size, pixels } = await look(page, await lastUpload(page), [...CORNERS, [0.5, 0.5]]);
    assert.deepEqual(size, [200, 200]);
    pixels.slice(0, 4).forEach((pixel) => isColor(pixel, CLEAR, 'a corner'));
    isColor(pixels[4], [...RED, 255], 'the middle');
    await done();
  },
  ['wide']
);

check(
  'a photo that is turned is cut as it is seen',
  async (view) => {
    const { page, choose, done } = await settingsAt(view);
    await choose(TURNED);
    await opened(page);
    // It lies on its side in the file, 120 by 60, and is seen upright.
    const seen = await stageIn(page).locator('> img').boundingBox();
    assert.ok(Math.abs(seen.height / seen.width - 2) < 0.02, `${seen.width} by ${seen.height}`);
    for (let step = 0; step < 20; step += 1) await stageIn(page).press('ArrowDown');
    await takeCut(page);
    const points = [0.1, 0.3, 0.5, 0.7, 0.9].flatMap((x) => [0.1, 0.5, 0.9].map((y) => [x, y]));
    const cut = await look(page, await lastUpload(page), points);
    assert.deepEqual(cut.size, [60, 60]);
    // The upper half of the photo as the browser shows it.
    const whole = await look(
      page,
      TURNED.buffer,
      points.map(([x, y]) => [x, y / 2])
    );
    assert.deepEqual(whole.size, [60, 120]);
    cut.pixels.forEach((pixel, index) =>
      isColor(pixel, whole.pixels[index], `at ${points[index]}`)
    );
    await done();
  },
  ['wide']
);

check(
  'one that is square already goes on unchanged',
  async (view) => {
    const { page, choose, kept, done } = await settingsAt(view);
    const moving = file(movingGif({ ...frames, height: 90 }), 'image/gif');
    for (const [index, chosen] of [square, moving].entries()) {
      await choose(chosen);
      await opened(page);
      // Nearer and back is no cut either.
      await stageIn(page).press('+');
      await stageIn(page).press('-');
      await takeCut(page);
      await eventually(kept, index + 1);
      // What is made of it afterwards is as before; so small a one is left alone.
      if (chosen === square) assert.ok((await lastUpload(page)).equals(square.buffer));
    }
    await done();
  },
  ['wide']
);

check(
  'what is no picture says so, and there is nothing to use',
  async (view) => {
    const at = await creating(view);
    const { page } = at;
    await at.choose(file(Buffer.from('no picture')));
    await boxIn(page)
      .getByRole('alert')
      .getByText('Dirac cannot read this picture. Choose another one.')
      .waitFor();
    assert.equal(await inBox(page, 'Use picture').count(), 0);
    await page.keyboard.press('Enter');
    await inBox(page, 'Cancel').click();
    await gone(page);
    await at.form.getByRole('button', { name: 'Add a picture' }).waitFor();
    await at.done();
  },
  ['wide', 'phone']
);

[
  { width: 1000, height: 480 },
  { width: 320, height: 568 },
  { width: 844, height: 390 },
].forEach((viewport) =>
  check(
    `it fits in a window of ${viewport.width} by ${viewport.height}`,
    async (view) => {
      const at = await creating(view, 'space', { viewport });
      await at.choose(wide);
      await opened(at.page);
      await looksRight(at.page);
      await takeCut(at.page);
      await at.shown();
      await at.done();
    },
    [viewport.height === 480 ? 'wide' : 'phone']
  )
);

check(
  'the icon of a role is taken whole',
  async (view) => {
    const { page, settings, done } = await open(view, {
      at: `settings=permissions&settingsRoom=${encodeURIComponent('!astro:harbor.example')}`,
    });
    await settings.getByRole('button', { name: 'Edit roles' }).click();
    await settings.getByRole('button', { name: 'Name, color and icon of Moderator' }).click();
    await chooseFiles(
      page,
      settings.getByRole('button', { name: 'Upload a picture for Moderator' }),
      wide
    );
    await settings.getByRole('button', { name: 'Remove the icon of Moderator' }).waitFor();
    assert.equal(await boxIn(page).count(), 0);
    assert.deepEqual((await look(page, await lastUpload(page), [])).size, [600, 400]);
    await done();
  },
  ['wide', 'phone']
);

check(
  'the picture of a pack is taken whole',
  async (view) => {
    const at = await blank(view, {});
    const { page } = at;
    await page.goto(`${origin}/tests/pack-management.html`);
    await page.waitForFunction(() => window.packManagement);
    await page.evaluate(() => window.packManagement.mount('room', true));
    await chooseFiles(page, page.getByRole('button', { name: /^Change the picture of/ }), wide);
    await eventually(async () => (await uploads(page)).length, 1);
    assert.equal(await boxIn(page).count(), 0);
    assert.deepEqual((await look(page, await lastUpload(page), [])).size, [600, 400]);
    await finish(at);
  },
  ['wide']
);

await run();
