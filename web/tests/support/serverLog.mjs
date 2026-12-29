// What the media server and the homeserver of a test wrote, for a run whose results are public. Of
// each line only known fields, plain words and numbers are kept: so no person, room, device,
// address, key or token is in it, whatever the server writes.

import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { errorsIn, where } from './browserLog.mjs';

/** The fields of LiveKit's lines that are told, where they are a word, a number or yes and no. */
const FIELDS = [
  'reason',
  'transport',
  'connectionType',
  'state',
  'source',
  'kind',
  'muted',
  'isExpectedToResume',
  'reconnect',
];
/** Their values; one word in capitals only from here, as an ID of a device looks the same. */
const VALUE =
  /^(?:true|false|\d{1,4}|[A-Z]?[a-z]{1,14}|[A-Z]+(?:_[A-Z]+)+|PUBLISHER|SUBSCRIBER|JOINING|JOINED|ACTIVE|DISCONNECTED|MICROPHONE|CAMERA|AUDIO|VIDEO|UDP|TCP|TURN|UNKNOWN|NONE)$/;
/** A word as people write it, or a short name in capitals; an ID or a key is neither. */
const WORD = /^\(?(?:[A-Z]?[a-z]{1,18}|[A-Z]{2,4}|\d{1,4})[),:;.]*$/;

/** The plain words of a text; whatever else is in it is a dot. */
export const words = (text) =>
  text
    .split(/\s+/)
    .filter(Boolean)
    .map((one) => (WORD.test(one) ? one : '.'))
    .join(' ')
    .replace(/\.(?: \.)+/g, '.')
    .slice(0, 200);

/** Which of the test's accounts, whose user names are `names`, a text is of. */
const whose = (text, names) => {
  const at = names.findIndex((name) => text.startsWith(`@${name}:`));
  return at < 0 ? 'a stranger' : `account ${at + 1}`;
};

/**
 * A line of LiveKit's log: when, how grave, where in its program, what, and of whom.
 *
 * @param {string} line
 * @param {string[]} names
 */
export const mediaLine = (line, names) => {
  const [at, level, ...rest] = line.split('\t');
  if (!/^\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d{4})$/.test(at) || !/^[A-Z]{4,5}$/.test(level)) {
    return undefined;
  }
  const [program] = rest.join('\t').match(/\b[a-z_0-9]{1,40}\.go:\d{1,5}(?=\t)/) ?? [''];
  const [what = '', data = '{}'] = rest.slice(rest.findIndex((one) => one.endsWith(program)) + 1);
  let known = {};
  try {
    known = JSON.parse(data);
  } catch {
    // Without its fields, then.
  }
  const told = FIELDS.filter((name) => name in known && VALUE.test(String(known[name]))).map(
    (name) => `${name} ${known[name]}`
  );
  if (typeof known.participant === 'string') told.unshift(whose(known.participant, names));
  if (typeof known.error === 'string') told.push(`error: ${words(known.error)}`);
  return [at, level, program, words(what), told.join(', ')].filter(Boolean).join(' ');
};

/**
 * A line of Synapse's log: when, how grave, by which part, and what; of a request who asked, where,
 * how long it took and what the answer was.
 *
 * @param {string} line
 * @param {string[]} names
 */
export const homeserverLine = (line, names) => {
  const [, day, time, part, level, request, what] =
    line.match(
      /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d,\d{3}) - ([a-z_.]{1,60})(?:\.\d+)? - \d+ - ([A-Z]{4,8}) - (\S*) ?- (.*)$/
    ) ?? [];
  if (!day) {
    // How a report of an error ends.
    const [kind] = line.match(/^[A-Za-z_.]{0,60}(?:Error|Exception)\b/) ?? [];
    return kind && `  ${kind}`;
  }
  const head = [
    `${day}T${time.replace(',', '.')}Z`,
    level,
    part,
    /^[A-Z]{3,7}-\d+$/.test(request) ? request : '',
  ];
  const [, took, status, cut, method, path] =
    what.match(/Processed request: ([\d.]+)sec\/.* (\d{3})(!?) "([A-Z]{3,7}) (\S+) HTTP/) ?? [];
  if (took) {
    const [, user = ''] = what.match(/\{(@[^}]+)\}/) ?? [];
    head.push(
      user && whose(user, names),
      `${method} ${where(`http://127.0.0.1${path}`).slice(1)}`,
      status,
      `after ${took} s`,
      cut && 'the other side had gone'
    );
  } else {
    const errors = errorsIn(what);
    head.push(words(what), errors === 'no known kind' ? '' : errors);
  }
  return head.filter(Boolean).join(' ');
};

/** Reads on in a file that is still written: its whole lines since the last time. */
export const newLines = (file) => {
  let at = 0;
  let rest = Buffer.alloc(0);
  return () => {
    let open;
    try {
      open = openSync(file, 'r');
    } catch {
      return [];
    }
    try {
      const { size } = fstatSync(open);
      // It began anew.
      if (size < at) at = 0;
      const more = Buffer.alloc(size - at);
      at += readSync(open, more, 0, more.length, at);
      const all = Buffer.concat([rest, more]);
      const end = all.lastIndexOf('\n') + 1;
      rest = all.subarray(end);
      return all.subarray(0, end).toString('utf8').split('\n').slice(0, -1);
    } finally {
      closeSync(open);
    }
  };
};
