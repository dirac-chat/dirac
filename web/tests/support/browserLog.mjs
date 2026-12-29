// What a browser of a test does, for a run nobody watched whose log is public. It writes no text of
// the page's, only words from the lists here and numbers: so no person, room, device, address, key or
// token can be in it, whatever the page says.

import { appendFileSync } from 'node:fs';

/** The parts of a request's path that are told; any other is a dot. */
const PARTS = new Set(
  (
    '_matrix client federation media v1 v2 v3 r0 unstable org.matrix.simplified_msc3575 ' +
    'org.matrix.msc4140 org.matrix.msc4143 org.matrix.msc4157 org.matrix.msc4195 ' +
    'account whoami account_data capabilities config delayed_events devices download filter join ' +
    'joined_members keys upload query claim device_signing signatures login members messages ' +
    'openid request_token profile publicRooms pushrules receipt register relations room_keys version ' +
    'rooms rtc transports send sendToDevice state sync thumbnail turnServer typing user versions ' +
    'org.matrix.msc3401.call.member m.room.encryption m.room.encrypted m.room.member ' +
    'org.matrix.msc4075.rtc.notification sfu get get_token validate widgets public element-call ' +
    'index.html config.json assets bundles'
  ).split(' ')
);
/** What widgets and their client ask each other. */
const ACTIONS = new Set(
  (
    'supported_api_versions content_loaded capabilities notify_capabilities send_event send_to_device ' +
    'read_events get_openid openid_credentials io.element.join io.element.close im.vector.hangup ' +
    'io.element.device_mute set_always_on_screen theme_change update_state ' +
    'org.matrix.msc2876.read_events org.matrix.msc3819.send_to_device ' +
    'org.matrix.msc4157.update_delayed_event org.matrix.msc4039.download_file ' +
    'org.matrix.msc4039.get_media_config town.robin.msc3846.turn_servers'
  ).split(' ')
);
const ERRORS =
  /\b(M_[A-Z_]{3,40}|(?:Type|Range|Reference|Syntax|Abort|Network|Timeout|NotAllowed|NotFound|NotReadable|InvalidState|Connection|Negotiation|Publish|Signal|Membership|Matrix|HTTP|ElementCall)Error)\b/g;

/** Where a request goes: this machine's port, and the parts of the path that are known. */
export const where = (address) => {
  let url;
  try {
    url = new URL(address);
  } catch {
    return '…';
  }
  const here = ['127.0.0.1', 'localhost'].includes(url.hostname);
  const parts = url.pathname.split('/').filter(Boolean);
  return `${here ? `:${url.port}` : '…'}/${parts
    .map((part) => (PARTS.has(part) ? part : '.'))
    .join('/')}`;
};

/** The kinds of error a text names. */
export const errorsIn = (text) =>
  [...new Set(text.match(ERRORS) ?? [])].join(' ') || 'no known kind';

/** A widget's message as the page passes it on: which way, what, and whether it is an answer. */
export const widgetSays = (text) => {
  const [mark, api, action, how] = text.split(' ');
  if (mark !== '[widget-says]' || !['fromWidget', 'toWidget'].includes(api)) return undefined;
  const known = ACTIONS.has(action) ? action : 'something else';
  return `${api} ${known}${['answered', 'refused'].includes(how) ? ` ${how}` : ''}`;
};

/** A key as LiveKit's client gives it to its worker: whose it is and its number, never the key. */
export const keyGiven = (text) => {
  const [, whose, number, when] =
    text.match(/^\[key-given\] (own|other) (\d{1,3}) (now|later)$/) ?? [];
  if (!whose) return undefined;
  return `${whose === 'own' ? 'own key' : "another's key"} ${number}${
    when === 'now' ? ', in use' : ''
  }`;
};

/** Runs in every frame: passes on which keys LiveKit's client gives to its worker. */
const tellKeys = () => {
  const post = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function postMessage(message, ...rest) {
    if (message?.kind === 'setKey') {
      const { isPublisher, keyIndex = 0, updateCurrentKeyIndex } = message.data ?? {};
      const when = updateCurrentKeyIndex ? 'now' : 'later';
      // eslint-disable-next-line no-console
      console.info(`[key-given] ${isPublisher ? 'own' : 'other'} ${keyIndex} ${when}`);
    }
    return post.call(this, message, ...rest);
  };
};

/** Runs in every frame: passes on what a widget and its client ask each other, without what for. */
const tellWidgets = () => {
  window.addEventListener('message', ({ data }) => {
    if (typeof data?.api !== 'string' || typeof data.action !== 'string') return;
    let how = 'asked';
    if (data.response) how = data.response.error ? 'refused' : 'answered';
    // eslint-disable-next-line no-console
    console.info(`[widget-says] ${data.api} ${data.action} ${how}`);
  });
};

/**
 * Writes what `page` does to `file`, each line with the time of day in UTC. Call it before the page
 * goes anywhere. What it gives back writes down the requests that are still open, and for how long.
 */
export const keepBrowserLog = async (page, file, most = 5_000) => {
  let lines = 0;
  const write = (what) => {
    lines += 1;
    // Its last line says until when nothing is missing.
    const told = lines < most ? what : 'the log is full';
    if (lines <= most) appendFileSync(file, `${new Date().toISOString().slice(11, 23)} ${told}\n`);
  };
  const open = new Map();
  await page.addInitScript(tellWidgets);
  await page.addInitScript(tellKeys);
  page.on('console', (one) => {
    const known = widgetSays(one.text()) ?? keyGiven(one.text());
    if (known) write(known);
    else if (one.type() === 'error') write(`error in the console: ${errorsIn(one.text())}`);
  });
  page.on('pageerror', (error) => write(`uncaught: ${errorsIn(`${error.name} ${error.message}`)}`));
  page.on('crash', () => write('the page crashed'));
  page.on('framenavigated', (frame) => write(`frame at ${where(frame.url())}`));
  page.on('framedetached', (frame) => write(`frame gone ${where(frame.url())}`));
  page.on('request', (one) => open.set(one, Date.now()));
  page.on('requestfinished', async (one) => {
    const took = Date.now() - open.get(one);
    open.delete(one);
    const status = (await one.response().catch(() => null))?.status();
    if (status >= 400 || took > 5_000) {
      write(`request ${one.method()} ${where(one.url())} ${status} after ${took} ms`);
    }
  });
  page.on('requestfailed', (one) => {
    const [why] = one.failure()?.errorText.match(/^net::ERR_[A-Z_]+$/) ?? ['failed'];
    write(`request ${one.method()} ${where(one.url())} ${why}`);
    open.delete(one);
  });
  return () =>
    open.forEach((since, one) =>
      write(`open for ${Date.now() - since} ms: ${one.method()} ${where(one.url())}`)
    );
};
