// LiveKit's signalling as it goes over the wire, for tests that listen to it or
// change it: the fields of a protobuf message, and the frames of a server.

const varint = (number) => {
  const bytes = [];
  let left = number;
  while (left > 127) {
    bytes.push((left % 128) + 128);
    left = Math.floor(left / 128);
  }
  return Buffer.from([...bytes, left]);
};
/** A field that has bytes: a text or another message. */
export const field = (number, data) => {
  const bytes = Buffer.from(data);
  return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
};
const readVarint = (data, at) => {
  let [value, times, next] = [0, 1, at];
  while (data[next] > 127) {
    value += (data[next] - 128) * times;
    times *= 128;
    next += 1;
  }
  return [value + data[next] * times, next + 1];
};
/** The fields of a message that have bytes, by their numbers, or with `kind` 0 those that are numbers; the last of each. */
export const fields = (data, kinds = 2) => {
  const found = new Map();
  let at = 0;
  while (at < data.length) {
    const [tag, start] = readVarint(data, at);
    const [value, next] = readVarint(data, start);
    const kind = tag % 8;
    if (kind === kinds)
      found.set(Math.floor(tag / 8), kind === 2 ? data.subarray(next, next + value) : value);
    if (kind === 2) at = next + value;
    else if (kind === 0) at = next;
    else at = start + (kind === 1 ? 8 : 4);
  }
  return found;
};

/** A whole message as a server sends it (RFC 6455), without a mask. */
export const frame = (data) => {
  const { length } = data;
  if (length < 126) return Buffer.concat([Buffer.from([0x82, length]), data]);
  if (length < 65_536)
    return Buffer.concat([Buffer.from([0x82, 126, length >> 8, length & 255]), data]);
  const head = Buffer.alloc(10);
  head.writeUInt16BE(0x827f);
  head.writeBigUInt64BE(BigInt(length), 2);
  return Buffer.concat([head, data]);
};

/** Takes a server's frames apart as they come: calls `each` with the whole frame, and what is in a message. */
export const frames = (each) => {
  let rest = Buffer.alloc(0);
  return (chunk) => {
    rest = Buffer.concat([rest, chunk]);
    while (rest.length >= 2) {
      let length = rest[1] & 127;
      let start = 2;
      if (length === 126) start = 4;
      if (length === 127) start = 10;
      if (rest.length < start) return;
      if (length === 126) length = rest.readUInt16BE(2);
      if (length === 127) length = Number(rest.readBigUInt64BE(2));
      const end = start + length;
      if (rest.length < end) return;
      each(rest.subarray(0, end), rest[0] === 0x82 ? rest.subarray(start, end) : undefined);
      rest = rest.subarray(end);
    }
  };
};

/** What a client sends, frame by frame as it came, and the message in each, which is masked (RFC 6455). */
export const asked = (each) => {
  let rest = Buffer.alloc(0);
  return (chunk) => {
    rest = Buffer.concat([rest, chunk]);
    for (;;) {
      if (rest.length < 6) return;
      const short = rest[1] & 127;
      const head = { 126: 4, 127: 10 }[short] ?? 2;
      if (rest.length < head + 4) return;
      let size = short;
      if (short === 126) size = rest.readUInt16BE(2);
      if (short === 127) size = Number(rest.readBigUInt64BE(2));
      const from = head + 4;
      if (rest.length < from + size) return;
      const mask = rest.subarray(head, from);
      each(
        rest.subarray(0, from + size),
        rest[0] === 0x82
          ? Buffer.from(rest.subarray(from, from + size).map((byte, at) => byte ^ mask[at % 4]))
          : undefined
      );
      rest = rest.subarray(from + size);
    }
  };
};
