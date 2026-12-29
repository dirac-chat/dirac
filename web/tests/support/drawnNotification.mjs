// What Android draws of a notification, read from the screen: that a
// notification holds a picture does not say that the shade shows it.

import { execFileSync } from 'node:child_process';

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** The screen as `screencap` writes it: four bytes a pixel after a short header. */
export const readScreen = (bytes) => {
  const width = bytes.readUInt32LE(0);
  const height = bytes.readUInt32LE(4);
  return { width, height, pixels: bytes.subarray(bytes.length - width * height * 4) };
};

/** How many of the pixels of `screen` within `bounds` show `color`. */
export const pixelsOf = ({ width, height, pixels }, [x1, y1, x2, y2], color) => {
  let count = 0;
  for (let y = Math.max(0, y1); y < Math.min(height, y2); y += 1) {
    for (let x = Math.max(0, x1); x < Math.min(width, x2); x += 1) {
      const at = (y * width + x) * 4;
      if (color.every((value, channel) => Math.abs(pixels[at + channel] - value) <= 6)) count += 1;
    }
  }
  return count;
};

const boundsOf = (node) =>
  /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node)?.slice(1).map(Number);

/**
 * The bounds of the notification that says `text`, then those of the group
 * it is in, if it is shown in one.
 */
export const rowsSaying = (dump, text) => {
  const nodes = dump.split('<node ');
  const said = nodes.find((node) => / text="([^"]*)"/.exec(node)?.[1].includes(text));
  const at = said && boundsOf(said);
  if (!at) return [];
  const named = (id) => nodes.filter((node) => node.includes(`resource-id="${id}"`));
  const rows = named('com.android.systemui:id/expandableNotificationRow');
  // Android 10 does not name the row, only what is in it.
  return (rows.length ? rows : named('android:id/status_bar_latest_event_content'))
    .map(boundsOf)
    .filter(
      (row) => row && row[0] <= at[0] && row[1] <= at[1] && row[2] >= at[2] && row[3] >= at[3]
    )
    .sort((a, b) => a[3] - a[1] - (b[3] - b[1]));
};

/**
 * Opens the shade anew. Android drops a shade that is opened while it still
 * closes, or draws it without giving it the focus, and then `uiautomator`
 * reads what is behind. `adb` runs one adb command for the device.
 */
export const openShade = async (adb) => {
  adb('shell', 'cmd statusbar collapse');
  for (let looked = 0; looked < 30; looked += 1) {
    /* eslint-disable no-await-in-loop */
    const shade = adb('shell', 'dumpsys window NotificationShade').toString();
    if (!shade.includes('isVisible=true')) break;
    await sleep(100);
    /* eslint-enable no-await-in-loop */
  }
  adb('shell', 'cmd statusbar expand-notifications');
};

/** How long a device may take from its start until its shade can be read. */
const UNREAD_MS = 150_000;

/**
 * What is on the screen, or nothing where it cannot be read: `uiautomator` waits for a second in
 * which nothing moves, and leaves the file as it was when none comes.
 */
const readWindow = (adb) => {
  adb('shell', 'rm -f /sdcard/dirac-ui.xml; uiautomator dump /sdcard/dirac-ui.xml || true');
  const dump = adb('shell', 'cat /sdcard/dirac-ui.xml 2>/dev/null || true').toString();
  return dump.includes('<hierarchy') ? dump : undefined;
};

/**
 * Waits until the open shade draws `color`, a whole picture of it, in the
 * notification that says `text`: the picture of its conversation, or with
 * `expand` any in it once it is opened out (each sender's beside what they
 * said). `save` gets the last screen looked at, as a PNG. `timeout` counts from
 * when the shade can be read: Android 17 goes on drawing it anew for about a
 * minute after the device started.
 */
export const pictureDrawn = async (
  { serial, save },
  text,
  color,
  { expand = false, timeout = 30_000 } = {}
) => {
  const adb = (...args) =>
    execFileSync('adb', [...(serial ? ['-s', serial] : []), ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 30_000,
    });
  let deadline = Date.now() + UNREAD_MS;
  let seen = 'the shade could not be read';
  let read = false;
  adb('shell', 'input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard');
  try {
    for (let tried = 0; ; tried += 1) {
      /* eslint-disable no-await-in-loop */
      // Left open between looks, so that a slow device gets to the end of
      // its animations; opened anew now and then, should it have closed.
      if (tried % 4 === 0) {
        await openShade(adb);
      }
      await sleep(1_500);
      let dump = readWindow(adb);
      if (dump && !read) {
        read = true;
        deadline = Date.now() + timeout;
      }
      if (dump) seen = 'the notification was not in the shade';
      let rows = rowsSaying(dump ?? '', text);
      // A group is opened out first, then the notification in it.
      for (let opened = 0; expand && dump && opened < 2; opened += 1) {
        const buttons = dump
          .split('<node ')
          .filter((node) => /content-desc="Expand"/.test(node))
          .map(boundsOf);
        const button = rows
          .map((row) => buttons.find((at) => at && at[1] >= row[1] && at[3] <= row[3]))
          .find(Boolean);
        if (!button) break;
        const [x1, y1, x2, y2] = button;
        adb('shell', `input tap ${Math.round((x1 + x2) / 2)} ${Math.round((y1 + y2) / 2)}`);
        await sleep(1_500);
        dump = readWindow(adb);
        rows = rowsSaying(dump ?? '', text);
      }
      const [row] = rows;
      if (row) {
        const count = pixelsOf(readScreen(adb('exec-out', 'screencap')), row, color);
        // A picture is 24 dp across at its smallest, beside a message.
        if (count >= 800) return count;
        seen = `${count} pixels of rgb(${color.join(', ')}) in the notification at ${row}`;
      }
      if (Date.now() > deadline) {
        if (save) save(adb('exec-out', 'screencap', '-p'));
        throw new Error(`Android does not draw the picture beside "${text}": ${seen}`);
      }
      await sleep(500);
      /* eslint-enable no-await-in-loop */
    }
  } finally {
    adb('shell', 'cmd statusbar collapse');
  }
};
