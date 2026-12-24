/* eslint-disable no-bitwise, max-classes-per-file -- the wire format's flags and its two directions */
// A desktop notification server for the desktop suite: it takes the name
// org.freedesktop.Notifications on the D-Bus session bus, keeps every
// notification it is sent, and clicks one when asked, as a desktop's
// notification daemon does. Only as much of the D-Bus wire format as that
// takes is here: little-endian messages, and the types the notification
// interface uses.

import { createConnection } from 'node:net';
import { once } from 'node:events';

const NAME = 'org.freedesktop.Notifications';
const PATH = '/org/freedesktop/Notifications';

/** The socket path of a `unix:` D-Bus address. */
const socketPath = (address) => {
  const unix = address
    .split(';')
    .find((entry) => entry.startsWith('unix:'))
    ?.slice('unix:'.length);
  if (!unix) throw new Error(`no unix socket in the D-Bus address ${address}`);
  const params = Object.fromEntries(
    unix.split(',').map((pair) => {
      const at = pair.indexOf('=');
      return [pair.slice(0, at), decodeURIComponent(pair.slice(at + 1))];
    })
  );
  if (params.path) return params.path;
  if (params.abstract) return `\0${params.abstract}`;
  throw new Error(`no socket path in the D-Bus address ${address}`);
};

/** Where the single complete type starting at `at` in `signature` ends. */
const typeEnd = (signature, at) => {
  const code = signature[at];
  if (code === 'a') return typeEnd(signature, at + 1);
  if (code === '(' || code === '{') {
    const close = code === '(' ? ')' : '}';
    let next = at + 1;
    while (signature[next] !== close) next = typeEnd(signature, next);
    return next + 1;
  }
  return at + 1;
};

/** The single complete types of a signature. */
const typesOf = (signature) => {
  const types = [];
  for (let at = 0; at < signature.length; at = typeEnd(signature, at)) {
    types.push(signature.slice(at, typeEnd(signature, at)));
  }
  return types;
};

const ALIGNMENT = { y: 1, g: 1, v: 1, n: 2, q: 2, x: 8, t: 8, d: 8, '(': 8, '{': 8 };
const alignmentOf = (type) => ALIGNMENT[type[0]] ?? 4;

/** Marshals values; offsets count from the start of the message. */
class Writer {
  constructor() {
    this.buffer = Buffer.alloc(4096);
    this.at = 0;
  }

  room(length) {
    if (this.at + length <= this.buffer.length) return;
    const bigger = Buffer.alloc((this.buffer.length + length) * 2);
    this.buffer.copy(bigger);
    this.buffer = bigger;
  }

  align(alignment) {
    while (this.at % alignment !== 0) this.byte(0);
  }

  byte(value) {
    this.room(1);
    this.buffer[this.at] = value;
    this.at += 1;
  }

  uint32(value) {
    this.align(4);
    this.room(4);
    this.buffer.writeUInt32LE(value >>> 0, this.at);
    this.at += 4;
  }

  int32(value) {
    this.align(4);
    this.room(4);
    this.buffer.writeInt32LE(value, this.at);
    this.at += 4;
  }

  text(bytes) {
    this.room(bytes.length + 1);
    bytes.copy(this.buffer, this.at);
    this.at += bytes.length;
    this.byte(0);
  }

  write(type, value) {
    switch (type[0]) {
      case 'y':
        this.byte(value);
        break;
      case 'b':
        this.uint32(value ? 1 : 0);
        break;
      case 'i':
        this.int32(value);
        break;
      case 'u':
        this.uint32(value);
        break;
      case 's':
      case 'o': {
        const bytes = Buffer.from(value, 'utf8');
        this.uint32(bytes.length);
        this.text(bytes);
        break;
      }
      case 'g': {
        const bytes = Buffer.from(value, 'utf8');
        this.byte(bytes.length);
        this.text(bytes);
        break;
      }
      case 'v':
        this.write('g', value[0]);
        this.write(value[0], value[1]);
        break;
      case 'a': {
        this.align(4);
        const lengthAt = this.at;
        this.uint32(0);
        const element = type.slice(1);
        this.align(alignmentOf(element));
        const start = this.at;
        if (element[0] === '{') {
          const [keyType, valueType] = typesOf(element.slice(1, -1));
          Object.entries(value).forEach(([key, item]) => {
            this.align(8);
            this.write(keyType, key);
            this.write(valueType, item);
          });
        } else {
          value.forEach((item) => this.write(element, item));
        }
        this.buffer.writeUInt32LE(this.at - start, lengthAt);
        break;
      }
      case '(':
        this.align(8);
        typesOf(type.slice(1, -1)).forEach((member, index) => this.write(member, value[index]));
        break;
      default:
        throw new Error(`cannot marshal the D-Bus type ${type}`);
    }
  }

  bytes() {
    return this.buffer.subarray(0, this.at);
  }
}

/** Unmarshals values; offsets count from the start of the message. */
class Reader {
  constructor(buffer, at) {
    this.buffer = buffer;
    this.at = at;
  }

  align(alignment) {
    this.at += (alignment - (this.at % alignment)) % alignment;
  }

  fixed(alignment, read) {
    this.align(alignment);
    const value = read(this.at);
    this.at += alignment;
    return value;
  }

  read(type) {
    const { buffer } = this;
    switch (type[0]) {
      case 'y':
        return this.fixed(1, (at) => buffer[at]);
      case 'n':
        return this.fixed(2, (at) => buffer.readInt16LE(at));
      case 'q':
        return this.fixed(2, (at) => buffer.readUInt16LE(at));
      case 'b':
        return this.fixed(4, (at) => buffer.readUInt32LE(at) !== 0);
      case 'i':
        return this.fixed(4, (at) => buffer.readInt32LE(at));
      case 'u':
      case 'h':
        return this.fixed(4, (at) => buffer.readUInt32LE(at));
      case 'x':
        return this.fixed(8, (at) => buffer.readBigInt64LE(at));
      case 't':
        return this.fixed(8, (at) => buffer.readBigUInt64LE(at));
      case 'd':
        return this.fixed(8, (at) => buffer.readDoubleLE(at));
      case 's':
      case 'o': {
        const length = this.read('u');
        const value = buffer.toString('utf8', this.at, this.at + length);
        this.at += length + 1;
        return value;
      }
      case 'g': {
        const length = this.read('y');
        const value = buffer.toString('utf8', this.at, this.at + length);
        this.at += length + 1;
        return value;
      }
      case 'v': {
        const signature = this.read('g');
        return [signature, this.read(signature)];
      }
      case 'a': {
        const length = this.read('u');
        const element = type.slice(1);
        this.align(alignmentOf(element));
        const end = this.at + length;
        if (element[0] === '{') {
          const [keyType, valueType] = typesOf(element.slice(1, -1));
          const entries = {};
          while (this.at < end) {
            this.align(8);
            const key = this.read(keyType);
            entries[key] = this.read(valueType);
          }
          return entries;
        }
        const items = [];
        while (this.at < end) items.push(this.read(element));
        return items;
      }
      case '(':
        this.align(8);
        return typesOf(type.slice(1, -1)).map((member) => this.read(member));
      default:
        throw new Error(`cannot unmarshal the D-Bus type ${type}`);
    }
  }
}

const METHOD_CALL = 1;
const METHOD_RETURN = 2;
const ERROR = 3;
const SIGNAL = 4;
const NO_REPLY_EXPECTED = 1;
const FIELD = { path: 1, interface: 2, member: 3, error: 4, replySerial: 5, destination: 6 };
const FIELD_TYPE = {
  path: 'o',
  interface: 's',
  member: 's',
  error: 's',
  replySerial: 'u',
  destination: 's',
};

const encode = (type, serial, fields, signature = '', body = []) => {
  const bodyWriter = new Writer();
  typesOf(signature).forEach((member, index) => bodyWriter.write(member, body[index]));
  const bodyBytes = bodyWriter.bytes();
  const header = new Writer();
  header.byte(0x6c);
  header.byte(type);
  header.byte(NO_REPLY_EXPECTED);
  header.byte(1);
  header.uint32(bodyBytes.length);
  header.uint32(serial);
  const headerFields = Object.entries(fields).map(([name, value]) => [
    FIELD[name],
    [FIELD_TYPE[name], value],
  ]);
  if (signature) headerFields.push([8, ['g', signature]]);
  header.write('a(yv)', headerFields);
  header.align(8);
  return Buffer.concat([header.bytes(), bodyBytes]);
};

const decode = (buffer) => {
  if (buffer[0] !== 0x6c) throw new Error('a big-endian D-Bus message');
  const reader = new Reader(buffer, 12);
  const fields = Object.fromEntries(reader.read('a(yv)').map(([code, [, value]]) => [code, value]));
  reader.align(8);
  const signature = fields[8] ?? '';
  return {
    type: buffer[1],
    flags: buffer[2],
    serial: buffer.readUInt32LE(8),
    path: fields[1],
    interface: fields[2],
    member: fields[3],
    error: fields[4],
    replySerial: fields[5],
    sender: fields[7],
    body: typesOf(signature).map((member) => reader.read(member)),
  };
};

/** The length of the message at the start of `buffer`, once its header is there. */
const messageLength = (buffer) => {
  if (buffer.length < 16) return undefined;
  const headerLength = 16 + buffer.readUInt32LE(12);
  return headerLength + ((8 - (headerLength % 8)) % 8) + buffer.readUInt32LE(4);
};

/**
 * Starts the server on the session bus `DBUS_SESSION_BUS_ADDRESS` names.
 * `notifications` lists what it was sent, in order: `{ id, appName, summary,
 * body, actions, hints, replacesId, sender }`; `closed` the notifications
 * closed through `CloseNotification`; `stalled` the methods called while
 * stalled. With `markup`, it says that it reads
 * bodies as markup. `stall(true)` makes it take every later call and never
 * answer, as a hung notification daemon does.
 */
export const startNotificationServer = async ({
  address = process.env.DBUS_SESSION_BUS_ADDRESS,
  markup = false,
  reservedId = 0,
  name = NAME,
} = {}) => {
  if (!address) throw new Error('no D-Bus session bus (DBUS_SESSION_BUS_ADDRESS)');
  const socket = createConnection(socketPath(address));
  await once(socket, 'connect');
  try {
    // eslint-disable-next-line no-use-before-define
    return await serve(socket, markup, reservedId, name);
  } catch (error) {
    // Nothing of a server that did not start stays open.
    socket.destroy();
    throw error;
  }
};

const TRAY = 'org.kde.StatusNotifierWatcher';

/**
 * Stands for a desktop whose panel shows tray icons, without which the app
 * never hides its window. Where the session has one already, that serves.
 */
export const startTray = async () => {
  try {
    return await startNotificationServer({ name: TRAY });
  } catch (error) {
    if (error.message === `another program serves ${TRAY}`) return undefined;
    throw error;
  }
};

const serve = async (socket, markup, reservedId, served) => {
  let received = Buffer.alloc(0);
  let authenticated = false;
  let authLine;
  let serial = 0;
  // A replacement owner may already have given this number to another app.
  let lastId = reservedId;
  let stalled = false;
  let clickNext = false;
  let refuseNext = false;
  const calls = new Map();
  const notifications = [];
  const closed = [];
  // The calls taken while stalled, by method.
  const stalledCalls = [];

  const nextSerial = () => {
    serial += 1;
    return serial;
  };
  const send = (bytes) => socket.write(bytes);
  const signal = (member, signature, body) =>
    send(encode(SIGNAL, nextSerial(), { path: PATH, interface: NAME, member }, signature, body));

  const click = (id) => {
    signal('ActivationToken', 'us', [id, `dirac-test-token-${id}`]);
    signal('ActionInvoked', 'us', [id, 'default']);
    signal('NotificationClosed', 'uu', [id, 2]);
  };
  const errorReply = (call, name, message) => {
    if (call.flags & NO_REPLY_EXPECTED) return;
    send(
      encode(
        ERROR,
        nextSerial(),
        {
          error: name,
          replySerial: call.serial,
          destination: call.sender,
        },
        's',
        [message]
      )
    );
  };

  const answer = (call) => {
    if (stalled) {
      stalledCalls.push(call.member);
      return;
    }
    const reply = (signature = '', body = []) => {
      if (call.flags & NO_REPLY_EXPECTED) return;
      send(
        encode(
          METHOD_RETURN,
          nextSerial(),
          { replySerial: call.serial, destination: call.sender },
          signature,
          body
        )
      );
    };
    switch (call.member) {
      case 'Notify': {
        if (refuseNext) {
          refuseNext = false;
          errorReply(call, 'org.freedesktop.DBus.Error.Failed', 'refused by the test');
          return;
        }
        const [appName, replacesId, icon, summary, body, actions, hints, timeout] = call.body;
        lastId += 1;
        const id = replacesId || lastId;
        notifications.push({
          id,
          appName,
          replacesId,
          icon,
          summary,
          body,
          actions,
          hints: Object.fromEntries(Object.entries(hints).map(([key, [, value]]) => [key, value])),
          timeout,
          sender: call.sender,
        });
        if (clickNext) {
          clickNext = false;
          click(id);
        }
        reply('u', [id]);
        return;
      }
      case 'GetCapabilities':
        reply('as', [markup ? ['actions', 'body', 'body-markup'] : ['actions', 'body']]);
        return;
      case 'GetServerInformation':
        reply('ssss', ['dirac-tests', 'dirac', '1', '1.2']);
        return;
      case 'CloseNotification':
        closed.push(call.body[0]);
        reply();
        signal('NotificationClosed', 'uu', [call.body[0], 3]);
        return;
      case 'Ping':
        reply();
        return;
      // A tray (`startTray`): it shows whatever is registered.
      case 'RegisterStatusNotifierItem':
        reply();
        return;
      case 'Get':
        reply('v', [['b', true]]);
        return;
      case 'GetAll':
        reply('a{sv}', [{ IsStatusNotifierHostRegistered: ['b', true] }]);
        return;
      default:
        errorReply(call, 'org.freedesktop.DBus.Error.UnknownMethod', `no method ${call.member}`);
    }
  };

  const handle = (message) => {
    if (message.type === METHOD_RETURN || message.type === ERROR) {
      const pending = calls.get(message.replySerial);
      calls.delete(message.replySerial);
      if (message.type === ERROR)
        pending?.reject(new Error(`${message.error}: ${message.body[0]}`));
      else pending?.resolve(message.body);
    } else if (message.type === METHOD_CALL) {
      answer(message);
    }
  };

  socket.on('data', (chunk) => {
    received = Buffer.concat([received, chunk]);
    if (!authenticated) {
      const end = received.indexOf('\r\n');
      if (end < 0) return;
      authLine?.(received.toString('latin1', 0, end));
      received = received.subarray(end + 2);
      return;
    }
    for (;;) {
      const length = messageLength(received);
      if (length === undefined || received.length < length) return;
      handle(decode(received.subarray(0, length)));
      received = received.subarray(length);
    }
  });

  const call = (destination, path, iface, member, signature = '', body = []) =>
    new Promise((resolve, reject) => {
      const id = nextSerial();
      calls.set(id, { resolve, reject });
      const message = encode(
        METHOD_CALL,
        id,
        { path, interface: iface, member, destination },
        signature,
        body
      );
      // Replies are wanted here.
      message[2] = 0;
      send(message);
    });

  const authenticatedLine = new Promise((resolve) => {
    authLine = resolve;
  });
  socket.write(Buffer.from([0]));
  socket.write(`AUTH EXTERNAL ${Buffer.from(String(process.getuid())).toString('hex')}\r\n`);
  const line = await authenticatedLine;
  if (!line.startsWith('OK')) throw new Error(`the D-Bus session bus refused: ${line}`);
  authenticated = true;
  socket.write('BEGIN\r\n');

  const bus = ['org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus'];
  await call(...bus, 'Hello');
  const [owner] = await call(...bus, 'RequestName', 'su', [served, 4]);
  if (owner !== 1) throw new Error(`another program serves ${served}`);

  return {
    notifications,
    closed,
    stalled: stalledCalls,
    /** Clicks the notification `id`, as its default action. */
    click,
    /** Clicks the next notification before replying to Notify. */
    clickOnNext: () => {
      clickNext = true;
    },
    /** Refuses the next Notify without changing the existing notification. */
    refuseOnNext: () => {
      refuseNext = true;
    },
    /** Stops answering calls, or answers them again. */
    stall: (on) => {
      stalled = on;
    },
    release: async () => {
      await call(...bus, 'ReleaseName', 's', [served]);
      socket.destroy();
    },
    close: () => socket.destroy(),
  };
};
