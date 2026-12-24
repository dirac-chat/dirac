// What the suites that run against a real homeserver share: a second device
// of a test account, and a picture to upload.

import './ownHosts.mjs';
import { randomBytes } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';

/**
 * A second device of a test account, talking to the homeserver directly. It
 * does what other people and other devices would do, so the app can be
 * watched reacting to it.
 */
export const device = async (homeserver, { user, password }) => {
  const call = async (method, path, body, token, tries = 0) => {
    const response = await fetch(`${homeserver}/_matrix/client/v3${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await response.json();
    // A homeserver that limits how fast one account sends (Synapse behind
    // MAS does) says when to come back.
    if (response.status === 429 && json.errcode === 'M_LIMIT_EXCEEDED' && tries < 10) {
      await new Promise((resolve) => {
        setTimeout(resolve, Math.min(json.retry_after_ms ?? 1_000, 10_000));
      });
      return call(method, path, body, token, tries + 1);
    }
    if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(json)}`);
    return json;
  };
  const session = await call('POST', '/login', {
    type: 'm.login.password',
    identifier: { type: 'm.id.user', user },
    password,
  });
  const token = session.access_token;
  const userId = session.user_id;
  const room = (roomId) => encodeURIComponent(roomId);
  let txn = 0;
  const sendEvent = (roomId, type, content) => {
    txn += 1;
    return call(
      'PUT',
      `/rooms/${room(roomId)}/send/${type}/test-${Date.now()}-${txn}`,
      content,
      token
    );
  };
  return {
    userId,
    deviceId: session.device_id,
    server: userId.split(':').slice(1).join(':'),
    createRoom: async (request) => (await call('POST', '/createRoom', request, token)).room_id,
    join: (roomId) => call('POST', `/join/${room(roomId)}`, {}, token),
    setState: (roomId, type, stateKey, content) =>
      call(
        'PUT',
        `/rooms/${room(roomId)}/state/${type}/${encodeURIComponent(stateKey)}`,
        content,
        token
      ),
    /** Sends a text message and returns its event ID. */
    send: async (roomId, body) =>
      (await sendEvent(roomId, 'm.room.message', { msgtype: 'm.text', body })).event_id,
    /** Sends any message-like event and returns its event ID. */
    sendEvent: async (roomId, type, content) => (await sendEvent(roomId, type, content)).event_id,
    /** Deletes an event. */
    redact: (roomId, eventId) => {
      txn += 1;
      return call(
        'PUT',
        `/rooms/${room(roomId)}/redact/${encodeURIComponent(eventId)}/test-${Date.now()}-${txn}`,
        {},
        token
      );
    },
    /** The largest file the homeserver takes, if it says. */
    uploadLimit: async () => {
      const response = await fetch(`${homeserver}/_matrix/client/v1/media/config`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      return response.ok ? (await response.json())['m.upload.size'] : undefined;
    },
    setTyping: (roomId, typing) =>
      call(
        'PUT',
        `/rooms/${room(roomId)}/typing/${encodeURIComponent(userId)}`,
        typing ? { typing, timeout: 20000 } : { typing },
        token
      ),
    /** The latest events of a room, newest first. */
    latest: async (roomId, limit = 10) =>
      (await call('GET', `/rooms/${room(roomId)}/messages?dir=b&limit=${limit}`, undefined, token))
        .chunk,
    invite: (roomId, invitee) =>
      call('POST', `/rooms/${room(roomId)}/invite`, { user_id: invitee }, token),
    /**
     * The call transports the homeserver offers itself (`/rtc/transports`,
     * else its `.well-known`), as the app looks for them.
     */
    callTransports: async () => {
      /** @type {(path: string, headers?: Record<string, string>) => Promise<any>} */
      const read = (path, headers) =>
        fetch(`${homeserver}${path}`, { headers })
          .then((response) => (response.ok ? response.json() : {}))
          .catch(() => ({}));
      const offered = await read('/_matrix/client/v1/rtc/transports', {
        Authorization: `Bearer ${token}`,
      });
      if (offered.transports?.length) return offered.transports;
      return (await read('/.well-known/matrix/client'))['org.matrix.msc4143.rtc_foci'] ?? [];
    },
    /** Reads anything else of the client-server API. */
    get: (path) => call('GET', path, undefined, token),
    /** Posts to anything else of the client-server API. */
    post: (path, body) => call('POST', path, body, token),
    /** Puts to anything else of the client-server API. */
    put: (path, body) => call('PUT', path, body, token),
    /** Deletes anything else of the client-server API. */
    del: (path) => call('DELETE', path, undefined, token),
    /** Sets the account's picture, by its `mxc://` address. */
    setAvatar: (avatarUrl) =>
      call(
        'PUT',
        `/profile/${encodeURIComponent(userId)}/avatar_url`,
        { avatar_url: avatarUrl },
        token
      ),
    /** Marks an event as read, as another device of this account would. */
    readUpTo: (roomId, eventId) =>
      call(
        'POST',
        `/rooms/${room(roomId)}/receipt/m.read/${encodeURIComponent(eventId)}`,
        {},
        token
      ),
    getAccountData: (type) =>
      call('GET', `/user/${encodeURIComponent(userId)}/account_data/${type}`, undefined, token),
    setAccountData: (type, content) =>
      call('PUT', `/user/${encodeURIComponent(userId)}/account_data/${type}`, content, token),
    /** Uploads an image, or a file of the given type, and returns its `mxc://` address. */
    upload: async (bytes, type = 'image/png') => {
      const response = await fetch(`${homeserver}/_matrix/media/v3/upload?filename=picture.png`, {
        method: 'POST',
        headers: { 'Content-Type': type, Authorization: `Bearer ${token}` },
        body: bytes,
      });
      const json = await response.json();
      if (!response.ok) throw new Error(`upload: ${JSON.stringify(json)}`);
      return json.content_uri;
    },
    /** The content of a file on the homeserver, as text. */
    download: async (server, mediaId) => {
      const response = await fetch(
        `${homeserver}/_matrix/client/v1/media/download/${encodeURIComponent(
          server
        )}/${encodeURIComponent(mediaId)}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!response.ok) throw new Error(`download: ${response.status}`);
      return response.text();
    },
    /** The content of a file on the homeserver, as bytes. */
    downloadBytes: async (server, mediaId) => {
      const response = await fetch(
        `${homeserver}/_matrix/client/v1/media/download/${encodeURIComponent(
          server
        )}/${encodeURIComponent(mediaId)}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!response.ok) throw new Error(`download: ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    },
    /**
     * The length the homeserver gives a file with, uncompressed: 0 when it
     * gives none (Tuwunel and Continuwuity send media chunked).
     */
    mediaLength: async (server, mediaId) => {
      const response = await fetch(
        `${homeserver}/_matrix/client/v1/media/download/${encodeURIComponent(
          server
        )}/${encodeURIComponent(mediaId)}`,
        { headers: { Authorization: `Bearer ${token}`, 'Accept-Encoding': 'identity' } }
      );
      if (!response.ok) throw new Error(`download: ${response.status}`);
      await response.body?.cancel();
      return Number(response.headers.get('content-length'));
    },
  };
};

/** A square PNG of one color, or of noise, which does not compress. */
export const png = (size, color) => {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const frame = Buffer.alloc(8 + body.length);
    frame.writeUInt32BE(data.length, 0);
    body.copy(frame, 4);
    frame.writeUInt32BE(crc32(body), 4 + body.length);
    return frame;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = () =>
    Buffer.concat([
      Buffer.from([0]),
      color === 'noise'
        ? randomBytes(size * 3)
        : Buffer.concat(Array.from({ length: size }, () => Buffer.from(color))),
    ]);
  const line = row();
  const pixels = Buffer.concat(
    Array.from({ length: size }, () => (color === 'noise' ? row() : line))
  );
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

/** Repeats a check until it holds, for what the homeserver learns of late. */
/**
 * Lets every member of a room join its calls, as Dirac does for the rooms it
 * makes: the call membership's level alone is lowered, the rest of the power
 * levels stay as the homeserver wrote them.
 */
export const allowCalls = async (who, roomId) => {
  const path = `/rooms/${encodeURIComponent(roomId)}/state/m.room.power_levels/`;
  const levels = await who.get(path);
  await who.put(path, {
    ...levels,
    events: { ...levels.events, 'org.matrix.msc3401.call.member': levels.users_default ?? 0 },
  });
};

export const eventually = async (check, { timeout = 30_000, every = 250 } = {}) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const result = await check();
    if (result) return result;
    if (Date.now() > deadline) throw new Error('the condition never held');
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, every);
    });
  }
};

/**
 * Types a message into the composer of the open room and sends it.
 *
 * A browser tells the editor where the caret is a moment after the click
 * that put it there. A script types sooner than that, and what it types too
 * early is dropped: so the text is checked, and typed again if it is not
 * all there.
 */
export const say = async (page, text) => {
  const composer = page.locator('[data-editable-name="RoomInput"]');
  await composer.click();
  let typed = '';
  await eventually(async () => {
    await page.keyboard.type(text);
    typed = (await composer.innerText()).trim();
    if (typed === text) return true;
    // A question may have come over it: a click answers that, where the suite
    // says how, and gives the composer the focus again.
    await composer.click({ timeout: 5_000 }).catch(() => {});
    // Part of it may have gone in: start over from an empty composer.
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
    return false;
  }).catch(() => {
    throw new Error(
      `could not type ${JSON.stringify(text)}: the composer held ${JSON.stringify(typed)}`
    );
  });
  await page.keyboard.press('Enter');
};

const linkPreviewAnswers = new WeakMap();

/** Keeps encrypted link previews off in suites unrelated to that choice. */
export const keepLinkPreviewsOff = async (page) => {
  // The verification and recovery dialogs may sit above the room's question.
  const scope = page.locator(
    'body:not(:has([data-testid="verification-dialog"]:visible, [data-testid="recovery-dialog"]:visible, [data-testid="first-setup"]:visible))'
  );
  const question = scope.getByText('Show link previews here?', { exact: true });
  const keepOff = scope.getByRole('button', { name: 'Keep off', exact: true });
  const answer = { question, keptOff: false };
  await page.addLocatorHandler(question, async () => {
    try {
      await keepOff.click({ timeout: 10_000 });
      answer.keptOff = true;
    } catch (error) {
      // A room may close or a verification may open while the action waits.
      if (await question.isVisible()) throw error;
    }
  });
  linkPreviewAnswers.set(page, answer);
};

/** Whether the account of this page has previews off by an answer, whoever gave it where. */
const hasPreviewsOff = (page) =>
  page.evaluate(() => {
    const answers = Object.entries({ ...localStorage })
      .filter(([key]) => key.startsWith('encUrlPreview@'))
      .map(([, stored]) => JSON.parse(stored));
    return answers.length > 0 && answers.every(({ decided, show }) => decided && !show);
  });

/**
 * Waits until the question of the first encrypted room is answered with no:
 * on this page, or on another device of the account. That answer comes with
 * the account's settings once this one is verified, and nobody is asked again.
 */
export const waitForLinkPreviewsOff = async (page, options) => {
  const answer = linkPreviewAnswers.get(page);
  if (!answer) throw new Error('call keepLinkPreviewsOff before opening the encrypted room');
  await eventually(async () => {
    if (answer.keptOff) return true;
    if (!(await answer.question.isVisible())) return hasPreviewsOff(page);
    // Run Playwright's locator handlers without clicking behind the question.
    await page.locator('body').click({ trial: true, timeout: 10_000 });
    return answer.keptOff;
  }, options).catch((cause) => {
    throw new Error('the encrypted room’s link-preview question was not answered', { cause });
  });
};

/**
 * Starts the page again as after an update from a version that kept every
 * setting on the device: with those of `old`, and nothing answered since.
 */
export const updatedFrom = async (page, old) => {
  await Promise.all([
    page.waitForEvent('load'),
    page.evaluate((stored) => {
      Object.keys(localStorage)
        .filter((key) => key.startsWith('settingsOf'))
        .forEach((key) => localStorage.removeItem(key));
      localStorage.setItem('settings', stored);
      // At once: nothing of this version is written in between.
      window.location.reload();
    }, JSON.stringify(old)),
  ]);
};

/**
 * The dialog a sign-in opens to verify the new device: the one the sidebar
 * opens for the same need, with "Continue for now".
 */
export const signInPrompt = (page) =>
  page
    .locator('[data-testid="recovery-dialog"], [data-testid="first-setup"]')
    .filter({ has: page.getByTestId('verify-later') });

/** Goes on from the sign-in's prompt with the device unverified. */
export const continueForNow = async (page, options) => {
  const prompt = signInPrompt(page);
  await prompt.getByTestId('verify-later').click(options);
  await prompt.waitFor({ state: 'detached', ...options });
};

/** The sign-ins of this browser still to be asked to verify, as the app keeps them. */
export const signInsToAsk = (page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem('dirac-verify-sign-ins') ?? '{}'));

/**
 * For the suites that are not about it: goes on unverified from the prompt
 * a sign-in of a further device opens, whenever it is in the way of a step.
 */
export const goOnUnverified = (page) =>
  page.addLocatorHandler(page.getByTestId('verify-later'), async () => {
    await page
      .getByTestId('verify-later')
      .click({ timeout: 10_000 })
      .catch(async (error) => {
        if (await page.getByTestId('verify-later').isVisible()) throw error;
      });
  });
