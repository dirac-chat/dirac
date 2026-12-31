// The Android app's start in each theme: from the first frame that is no
// longer the launcher, every frame is in the theme the page then shows (the
// system splash, the window behind the page, the page), whatever the
// system's theme and the user's choice, none is black, and the system bars'
// icons are drawn for it. The screen is recorded on the device (screenrecord)
// and its frames decoded with ffmpeg, which must be on the PATH; without it
// the step says so and is skipped.

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeRecording, frameStrip, wrongFrames } from './x11Frames.mjs';
import { androidDevices } from './androidDevice.mjs';

/** Every start, in order. The last leaves the app as a fresh one would be. */
export const START_CASES = [
  { name: 'system-dark', system: 'dark', chosen: undefined },
  { name: 'chosen-light-system-dark', system: 'dark', chosen: 'light' },
  { name: 'chosen-dark-system-light', system: 'light', chosen: 'dark' },
  { name: 'system-light', system: 'light', chosen: undefined },
];

const WIDTH = 270;

/** Darker than this in each color is black: the dark theme's background is #1C1C1C. */
const BLACK = 12;
const RECORDED = '/data/local/tmp/dirac-start.mp4';

const hasFfmpeg = () => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

const wait = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Waits for the launcher to stand still: after a boot it draws itself for a
 * while, which would count as the app's first frames. A dialog of Android's
 * own over it ("System UI isn't responding") is named, and is no fault of
 * the app.
 */
const launcherSettled = async (adb) => {
  const look = () => adb('shell', 'screencap | md5sum').trim();
  const focus = () => /mCurrentFocus=([^\n]*)/.exec(adb('shell', 'dumpsys', 'window'))?.[1] ?? '';
  const until = Date.now() + 60_000;
  let before = look();
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    await wait(1000);
    const now = look();
    const front = focus();
    const blocked = /Application Not Responding/.test(front);
    if (now === before && front && !blocked) return;
    assert.ok(
      Date.now() < until,
      `Android's launcher did not come to rest: ${blocked ? front : 'it keeps changing'}`
    );
    before = now;
  }
};

/** How long the recording goes on once the app has drawn and it has that, in ms. */
const AFTER_DRAWN = 4000;

/** How often a start is recorded at most, where the recording missed the app. */
const TRIES = 3;

/**
 * Records the screen into `file` while `launch` runs and `AFTER_DRAWN`
 * longer. `launch` begins once the recording has its first frame, which is
 * then the launcher's: screenrecord takes over two seconds to get there on a
 * device that has just booted, under one later on, and its own time limit
 * already runs meanwhile. The file is empty until that first frame, and on a
 * busy machine grows only seconds after the screen changed.
 */
const recordScreen = async ({ adb, serial, file, launch }) => {
  adb('shell', 'rm', '-f', RECORDED);
  let said = '';
  const recorder = spawn(
    'adb',
    [
      ...(serial ? ['-s', serial] : []),
      'shell',
      `echo "recorder=$$"; exec screenrecord --time-limit 60 --bit-rate 8000000 ${RECORDED}`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  recorder.stdout.on('data', (data) => {
    said += data;
  });
  recorder.stderr.on('data', (data) => {
    said += data;
  });
  let ended = false;
  const done = new Promise((resolve) => {
    recorder.on('exit', () => {
      ended = true;
      resolve();
    });
  });
  try {
    const size = () =>
      Number(adb('shell', `stat -c %s ${RECORDED} 2>/dev/null || echo 0`).trim()) || 0;
    const until = Date.now() + 30_000;
    while (size() === 0) {
      assert.ok(!ended && Date.now() < until, `the screen recording did not begin: ${said.trim()}`);
      // eslint-disable-next-line no-await-in-loop
      await wait(100);
    }
    await wait(300);
    const before = size();
    await launch();
    const drawnBy = Date.now() + 20_000;
    while (size() <= before && Date.now() < drawnBy) {
      // eslint-disable-next-line no-await-in-loop
      await wait(200);
    }
    await wait(AFTER_DRAWN);
    assert.ok(!ended, `the screen recording ended early: ${said.trim()}`);
  } finally {
    const pid = /recorder=(\d+)/.exec(said)?.[1];
    // Interrupted, it completes the file.
    if (!ended && pid) adb('shell', `kill -INT ${pid} 2>/dev/null || true`);
    await Promise.race([done, wait(15_000)]);
    if (!ended) recorder.kill();
  }
  adb('pull', RECORDED, file);
};

/** The frames of `file`, `WIDTH` pixels wide, as R, G, B bytes, with their times in ms. */
const decode = (file) => {
  const probe = execFileSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height',
      '-of',
      'csv=p=0',
      file,
    ],
    { encoding: 'utf8' }
  );
  const [width, height] = probe.trim().split(',').map(Number);
  const scaledHeight = Math.round((height * WIDTH) / width / 2) * 2;
  const run = spawnSync(
    'ffmpeg',
    ['-v', 'info', '-i', file, '-vf', `scale=${WIDTH}:${scaledHeight},showinfo`].concat([
      '-fps_mode',
      'passthrough',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      'pipe:1',
    ]),
    { maxBuffer: 1 << 30 }
  );
  if (run.status !== 0) throw new Error(`ffmpeg could not decode the recording: ${run.stderr}`);
  const times = [...run.stderr.toString().matchAll(/pts_time:\s*([\d.]+)/g)].map((m) =>
    Math.round(Number(m[1]) * 1000)
  );
  const size = WIDTH * scaledHeight * 3;
  const frames = [];
  for (let i = 0; (i + 1) * size <= run.stdout.length; i += 1) {
    frames.push({
      t: times[i] ?? i * 16,
      width: WIDTH,
      height: scaledHeight,
      rgb: run.stdout.subarray(i * size, (i + 1) * size),
    });
  }
  return frames;
};

const luminance = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** How much of its brightest part a pixel's darkest one lacks where it is no gray. */
const COLORED = 0.2;

/**
 * Light, dark and launcher pixels of a frame, against the launcher's last
 * frame, and how many of all are black. With `coming`, the theme of a window
 * that Android fades in over the launcher, a pixel of the other theme that
 * the launcher explains (what it had there, or on the way from that to
 * `coming`) counts as the launcher's. So does a colored one: the app's windows
 * are gray in either theme, and where one slides, Android's wallpaper shows
 * without the icons that hid some of it in the launcher's frame.
 */
const judge = (frame, launcher, coming) => {
  let light = 0;
  let dark = 0;
  let same = 0;
  let black = 0;
  for (let at = 0; at < frame.rgb.length; at += 3 * 3) {
    const r = frame.rgb[at];
    const g = frame.rgb[at + 1];
    const b = frame.rgb[at + 2];
    const difference =
      Math.abs(r - launcher.rgb[at]) +
      Math.abs(g - launcher.rgb[at + 1]) +
      Math.abs(b - launcher.rgb[at + 2]);
    const bright = luminance(r, g, b);
    const behind = () => luminance(launcher.rgb[at], launcher.rgb[at + 1], launcher.rgb[at + 2]);
    const most = Math.max(r, g, b);
    const colored = most - Math.min(r, g, b) > most * COLORED;
    if (difference < 10) same += 1;
    else if (bright >= 128) {
      if (coming === 'dark' && (colored || bright < behind() + 6)) same += 1;
      else light += 1;
    } else if (coming === 'light' && (colored || bright > behind() - 6)) same += 1;
    else dark += 1;
    if (most < BLACK) black += 1;
  }
  return { light, dark, undrawn: same, black };
};

/**
 * What a recording with Android's animations shows of the app: from the
 * first frame it has a quarter of. The launcher, or its wallpaper, is seen
 * through and around a window that is coming, and between two windows of a
 * restart: that is no theme of the app's (`judge`, `coming`). Nor is a frame
 * the app has less than a quarter of: the launcher's own icons and search
 * bar come and go within that, and a window comes in larger. `covered` is
 * false if no window ever covered the launcher; `launcherAgain` counts the
 * frames that show it after one did.
 */
export const comingRecording = (frames, expected) => {
  const [launcher] = frames;
  const judged = frames.map((frame) => {
    const { light, dark, undrawn, black } = judge(frame, launcher, expected);
    const all = light + dark + undrawn;
    return light + dark > all * 0.25
      ? { ...frame, light, dark, undrawn, black }
      : { ...frame, light: 0, dark: 0, undrawn: all, black };
  });
  const share = (f) => f.undrawn / (f.light + f.dark + f.undrawn);
  const first = judged.findIndex((f) => share(f) < 1);
  const over = judged.findIndex((f) => share(f) < 0.3);
  if (first < 0) return { covered: false, launcherAgain: 0, frames: [] };
  const from = judged[first].t;
  return {
    covered: over > 0,
    launcherAgain: over < 0 ? 0 : judged.slice(over).filter((f) => share(f) > 0.5).length,
    mappedAfter: from - launcher.t,
    frames: judged.slice(first).map((f) => ({ ...f, t: f.t - from })),
  };
};

/** How much of a column's height must be in the other theme to count (the bars and what the page draws there aside). */
const COLUMN = 0.95;

/**
 * The frames that show a gap between two of the app's windows: a column from
 * top to bottom in the other theme, once the app has covered the screen.
 * Android slides one window past the other where it animates the change, and
 * its own background, in the system's theme, shows between them. Such a strip
 * is narrower than what `wrongFrames` tolerates. Where the launcher shows
 * again, the app has to cover it anew: until then the launcher is still seen
 * beside its window.
 */
export const gapFrames = (recording, expected) => {
  const wrong = (frame, x) => {
    let other = 0;
    let all = 0;
    for (let y = Math.round(frame.height * 0.1); y < frame.height * 0.9; y += 6) {
      const at = (y * frame.width + x) * 3;
      const bright = luminance(frame.rgb[at], frame.rgb[at + 1], frame.rgb[at + 2]);
      if (bright >= 128 !== (expected === 'light')) other += 1;
      all += 1;
    }
    return other >= all * COLUMN;
  };
  let covered = false;
  return recording.frames.filter((frame) => {
    if (frame.light + frame.dark === 0) {
      covered = false;
      return false;
    }
    for (let x = 0; x < frame.width; x += 1) if (wrong(frame, x)) return covered;
    covered = true;
    return false;
  });
};

/**
 * That the screen never was black: for a moment it had none of the app's
 * windows, nor a picture Android shows for one. In a dark theme such a frame
 * is not of the other theme, but darker than anything the app draws there.
 */
export const assertNeverBlack = (recording, name) => {
  const black = recording.frames.filter((f) => f.black > (f.light + f.dark + f.undrawn) * 0.75);
  assert.equal(
    black.length,
    0,
    black.length &&
      `${name}: the screen was black in ${black.length} frames, ${black[0].t} to ${
        black.at(-1).t
      } ms after the app's first frame`
  );
};

/** Whether the system bars' icons are dark (for a light theme), from the window's flags. */
const barsForLight = (adb, pkg) => {
  const windows = adb('shell', 'dumpsys', 'window', 'windows');
  const ours = windows
    .split(/\n(?=\s*Window #)/)
    .find((w) => w.includes(`${pkg}/`) && w.includes('MainActivity'));
  if (!ours) return undefined;
  // The window's requested appearance (`apr=`): the flags of light bars, or none.
  const appearance = /\bapr=([^\n]*)/.exec(ours)?.[1]?.trim() ?? '';
  return {
    status: /LIGHT_STATUS_BARS/.test(appearance),
    navigation: /LIGHT_NAVIGATION_BARS/.test(appearance),
    raw: appearance,
  };
};

/**
 * Starts the app in each of `START_CASES` and checks its first seconds,
 * writing a strip of them into `shots` (`start-<case>.png`). `android` is
 * Playwright's, for the device `serial` names (else the first). Leaves the app running with the system
 * light and no choice, and the system's night mode and animations as they
 * were. With `record`, only records.
 */
export const checkAndroidStarts = async ({ adb, android, serial, pkg, shots, record = false }) => {
  if (!hasFfmpeg()) {
    console.log('start: not checked, ffmpeg is not on the PATH');
    return;
  }
  const night = adb('shell', 'cmd', 'uimode', 'night').trim();
  const scales = [
    'window_animation_scale',
    'transition_animation_scale',
    'animator_duration_scale',
  ];
  const kept = scales.map((name) => adb('shell', 'settings', 'get', 'global', name).trim());
  const rotationSettings = ['accelerometer_rotation', 'user_rotation'];
  const rotation = rotationSettings.map((name) =>
    adb('shell', 'settings', 'get', 'system', name).trim()
  );
  const work = mkdtempSync(join(tmpdir(), 'dirac-start-'));
  const phones = await androidDevices(android);
  const phone = serial ? phones.find((one) => one.serial() === serial) : phones[0];
  assert.ok(phone, 'no Android device');
  // Playwright emulates a light system on the pages it attaches to: the
  // page is given the system's own theme back.
  const page = async () => {
    const attached = await (await phone.webView({ pkg }, { timeout: 60_000 })).page();
    await attached.emulateMedia({ colorScheme: null });
    return attached;
  };
  scales.forEach((name) => adb('shell', 'settings', 'put', 'global', name, '0'));
  try {
    // Keep the launcher and the activity in portrait. If they use different
    // orientations, screenrecord pads the activity with black bars.
    rotationSettings.forEach((name) => adb('shell', 'settings', 'put', 'system', name, '0'));
    // A first start, so that none of the recorded ones waits for what only
    // the first start after an install does.
    adb('shell', 'am', 'start', '-n', `${pkg}/.MainActivity`);
    await page();
    // Back once the app has drawn.
    const launch = () => adb('shell', 'am', 'start', '-W', '-n', `${pkg}/.MainActivity`);
    for (const [index, start] of START_CASES.entries()) {
      const expected = start.chosen ?? start.system;
      adb('shell', 'am', 'force-stop', pkg);
      adb('shell', 'cmd', 'uimode', 'night', start.system === 'dark' ? 'yes' : 'no');
      const file = join(work, `${start.name}.mp4`);
      let launcher;
      let judged;
      let first = -1;
      for (let tries = 1; first <= 0; tries += 1) {
        adb('shell', 'am', 'force-stop', pkg);
        adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
        // eslint-disable-next-line no-await-in-loop
        await wait(1500);
        // eslint-disable-next-line no-await-in-loop
        await launcherSettled(adb);
        // eslint-disable-next-line no-await-in-loop
        await recordScreen({ adb, serial, file, launch });
        const front = /mCurrentFocus=([^\n]*)/.exec(adb('shell', 'dumpsys', 'window'))?.[1] ?? '';
        const frames = decode(file);
        [launcher] = frames;
        judged = frames.map((frame) => ({ ...frame, ...judge(frame, launcher) }));
        first = judged.findIndex((f) => f.undrawn < (f.light + f.dark + f.undrawn) * 0.3);
        if (first <= 0) {
          if (shots) copyFileSync(file, join(shots, `start-${start.name}.mp4`));
          // A busy machine's recorder can miss the whole start: the app is
          // in front and the recording has only the launcher. Recorded again.
          assert.ok(
            front.includes(`${pkg}/`) && tries < TRIES,
            `${start.name}: the app never covered the launcher (${frames.length} frames, try ${tries}; in front: ${front})`
          );
          console.log(`start, ${start.name}: the recording missed the app, recorded again`);
        }
      }
      const from = judged[first].t;
      const recording = {
        mappedAfter: from - launcher.t,
        frames: judged.slice(first).map((f) => ({ ...f, t: f.t - from, undrawn: 0 })),
      };

      // eslint-disable-next-line no-await-in-loop
      const app = await page();
      // eslint-disable-next-line no-await-in-loop
      await app.waitForFunction(
        (theme) => document.documentElement.classList.contains(theme),
        `${expected}-theme`,
        {
          timeout: 30_000,
        }
      );
      const bars = barsForLight(adb, pkg);
      console.log(
        `start, ${start.name}: ${describeRecording(recording, expected)}; system bars ${
          bars ? bars.raw || 'for dark' : 'not found'
        }`
      );
      if (shots) {
        const { png, times } = frameStrip(recording);
        writeFileSync(join(shots, `start-${start.name}.png`), png);
        writeFileSync(join(shots, `start-${start.name}.json`), JSON.stringify({ expected, times }));
      }
      if (!record) {
        const wrong = wrongFrames(recording, expected);
        if (shots) copyFileSync(file, join(shots, `start-${start.name}.mp4`));
        assertNeverBlack(recording, start.name);
        if (!wrong.length && shots) rmSync(join(shots, `start-${start.name}.mp4`));
        assert.equal(
          wrong.length,
          0,
          wrong.length &&
            `${start.name}: ${wrong.length} frames not in the ${expected} theme, ${wrong[0].t} to ${
              wrong.at(-1).t
            } ms after the app's first frame`
        );
        assert.ok(bars, `${start.name}: the app's window is not in the window list`);
        assert.equal(
          bars.status,
          expected === 'light',
          `${start.name}: status bar icons for ${expected}`
        );
        assert.equal(
          bars.navigation,
          expected === 'light',
          `${start.name}: navigation bar icons for ${expected}`
        );
      }

      const next = START_CASES[index + 1];
      if (next) {
        // The next start's choice, made as the settings page makes it.
        // eslint-disable-next-line no-await-in-loop
        await app.evaluate((chosen) => {
          const settings = JSON.parse(localStorage.getItem('settings') ?? '{}');
          if (chosen) {
            settings.useSystemTheme = false;
            settings.themeId = `${chosen}-theme`;
          } else {
            settings.useSystemTheme = true;
            delete settings.themeId;
          }
          localStorage.setItem('settings', JSON.stringify(settings));
          window.location.reload();
        }, next.chosen ?? null);
        // While it runs, the bars follow the page's new theme, once the
        // page has loaded again.
        const now = next.chosen ?? start.system;
        const follows = (shown) =>
          shown?.status === (now === 'light') && shown.navigation === (now === 'light');
        // The next case ends the app, which must have written the choice to
        // its storage by then: a WebView does so within a few seconds.
        // eslint-disable-next-line no-await-in-loop
        await wait(3000);
        let changed = barsForLight(adb, pkg);
        for (let looked = 0; looked < 40 && !follows(changed); looked += 1) {
          // eslint-disable-next-line no-await-in-loop
          await wait(500);
          changed = barsForLight(adb, pkg);
        }
        console.log(
          `theme changed to ${now} while running: system bars ${changed?.raw || 'for dark'}`
        );
        if (!record) {
          assert.equal(
            changed?.status,
            now === 'light',
            `${start.name}: status bar icons after the change`
          );
          assert.equal(
            changed?.navigation,
            now === 'light',
            `${start.name}: navigation bar icons after the change`
          );
        }
      }
    }
  } finally {
    scales.forEach((name, i) =>
      adb('shell', 'settings', 'put', 'global', name, kept[i] === 'null' ? '1' : kept[i])
    );
    rotationSettings.forEach((name, i) => {
      if (rotation[i] === 'null') adb('shell', 'settings', 'delete', 'system', name);
      else adb('shell', 'settings', 'put', 'system', name, rotation[i]);
    });
    const was = /: (yes|no|auto|custom)/.exec(night)?.[1];
    if (was) adb('shell', 'cmd', 'uimode', 'night', was);
    adb('shell', 'rm', '-f', RECORDED);
    // Closing the device can hang once its pages are gone.
    await Promise.race([
      phone.close(),
      new Promise((resolve) => {
        setTimeout(resolve, 5000);
      }),
    ]);
    rmSync(work, { recursive: true, force: true });
  }
};

/**
 * Records the screen from the launcher while `launch` opens the app over an
 * activity it still has (android.lifecycle.mjs): from the first frame that
 * is no longer the launcher, every frame must be in the theme `expected`,
 * as in a cold start, none black, and the new window's system bars drawn for
 * it. Android's animations are on, as on a user's device: the app's window
 * fades in over the launcher (`comingRecording`). With them off, Android 12
 * and 13 on a busy device at times take one window of the restart away
 * before they show the next, which is a black frame or a few.
 * Without ffmpeg it says so and returns.
 */
export const checkRecreatedActivity = async ({
  adb,
  serial,
  pkg,
  expected,
  name,
  shots,
  launch,
}) => {
  if (!hasFfmpeg()) {
    console.log(`${name}: frames not checked, ffmpeg is not on the PATH`);
    return;
  }
  const scales = [
    'window_animation_scale',
    'transition_animation_scale',
    'animator_duration_scale',
  ];
  const kept = scales.map((setting) => adb('shell', 'settings', 'get', 'global', setting).trim());
  const work = mkdtempSync(join(tmpdir(), 'dirac-recreate-'));
  scales.forEach((setting) => adb('shell', 'settings', 'put', 'global', setting, '1'));
  try {
    const file = join(work, `${name}.mp4`);
    // Its way back Home is animated too.
    await launcherSettled(adb);
    await recordScreen({ adb, serial, file, launch });
    const frames = decode(file);
    assert.ok(frames.length > 2, `${name}: nothing recorded`);
    const recording = comingRecording(frames, expected);
    if (shots) copyFileSync(file, join(shots, `${name}.mp4`));
    assert.ok(recording.frames.length, `${name}: the app never came over the launcher`);
    const bars = barsForLight(adb, pkg);
    console.log(
      `${name}: ${describeRecording(recording, expected)}; the launcher again in ${
        recording.launcherAgain
      }; system bars ${bars ? bars.raw || 'for dark' : 'not found'}`
    );
    if (shots) {
      const { png, times } = frameStrip(recording);
      writeFileSync(join(shots, `${name}.png`), png);
      writeFileSync(join(shots, `${name}.json`), JSON.stringify({ expected, times }));
    }
    const wrong = wrongFrames(recording, expected);
    assertNeverBlack(recording, name);
    const gaps = gapFrames(recording, expected);
    assert.equal(
      gaps.length,
      0,
      gaps.length &&
        `${name}: a gap between two windows in ${gaps.length} frames, ${gaps[0].t} to ${
          gaps.at(-1).t
        } ms after the app's first frame`
    );
    assert.equal(
      wrong.length,
      0,
      wrong.length &&
        `${name}: ${wrong.length} frames not in the ${expected} theme, ${wrong[0].t} to ${
          wrong.at(-1).t
        } ms after the app's first frame`
    );
    assert.ok(recording.covered, `${name}: the app never covered the launcher`);
    if (shots) rmSync(join(shots, `${name}.mp4`));
    assert.ok(bars, `${name}: the app's window is not in the window list`);
    assert.equal(bars.status, expected === 'light', `${name}: status bar icons for ${expected}`);
    assert.equal(
      bars.navigation,
      expected === 'light',
      `${name}: navigation bar icons for ${expected}`
    );
  } finally {
    scales.forEach((setting, i) =>
      adb('shell', 'settings', 'put', 'global', setting, kept[i] === 'null' ? '1' : kept[i])
    );
    adb('shell', 'rm', '-f', RECORDED);
    rmSync(work, { recursive: true, force: true });
  }
};
