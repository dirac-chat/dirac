// When the media server got each packet of a call's sound, and when it sent it on, as the machine it
// runs on saw them pass: neither the app nor the browser has a word in it. What is in a packet is
// encrypted; how long it is tells a voice from silence.

/** The payload types of a microphone's sound, and of it sent twice over. */
const SOUND = [111, 63];

/** What `tcpdump` is asked for: the sound to and from the server's UDP port. */
export const soundFilter = (port) =>
  `udp port ${port} and udp[8] & 0xc0 = 0x80 and (${SOUND.map(
    (type) => `udp[9] & 0x7f = ${type}`
  ).join(' or ')})`;

/** All else that goes to it but what is no media at all (RTCP): the pictures. */
export const pictureFilter = (port) =>
  `udp dst port ${port} and udp[8] & 0xc0 = 0x80 and not (${SOUND.map(
    (type) => `udp[9] & 0x7f = ${type}`
  ).join(' or ')}) and not (udp[9] >= 192 and udp[9] <= 223)`;

/**
 * Takes what `tcpdump -w -` writes, piece by piece, and gives `told` a line for each packet: when, by
 * the machine's clock in ms, `in` or `out` of the server, its stream, its number, the time in the
 * sound, and how many bytes the sound takes.
 *
 * @param {number} port
 * @param {(line: string) => void} told
 */
export const soundPackets = (port, told) => {
  let rest = Buffer.alloc(0);
  let little;
  let before;
  const packet = (ms, bytes) => {
    const ip = bytes.subarray(before);
    if (ip.length < 20 || ip[0] >> 4 !== 4) return;
    const udp = ip.subarray((ip[0] & 15) * 4);
    const rtp = udp.subarray(8);
    if (rtp.length < 12) return;
    let head = 12 + (rtp[0] & 15) * 4;
    if (rtp[0] & 16) {
      if (rtp.length < head + 4) return;
      head += 4 + rtp.readUInt16BE(head + 2) * 4;
    }
    told(
      [
        ms.toFixed(1),
        udp.readUInt16BE(2) === port ? 'in' : 'out',
        rtp.readUInt32BE(8),
        rtp.readUInt16BE(2),
        rtp.readUInt32BE(4),
        udp.readUInt16BE(4) - 8 - head,
      ].join(' ')
    );
  };
  return (piece) => {
    rest = Buffer.concat([rest, piece]);
    const read = (at) => (little ? rest.readUInt32LE(at) : rest.readUInt32BE(at));
    if (before === undefined) {
      if (rest.length < 24) return;
      little = rest.readUInt32LE(0) === 0xa1b2c3d4;
      if (!little && rest.readUInt32BE(0) !== 0xa1b2c3d4)
        throw new Error('not what tcpdump writes');
      // What goes before the address on the loopback: four bytes on a Mac, as on Ethernet on Linux.
      before = { 0: 4, 1: 14 }[read(20) & 0xffff];
      if (before === undefined) throw new Error('tcpdump writes of another kind of network');
      rest = rest.subarray(24);
    }
    while (rest.length >= 16 && rest.length >= 16 + read(8)) {
      packet(read(0) * 1_000 + read(4) / 1_000, rest.subarray(16, 16 + read(8)));
      rest = rest.subarray(16 + read(8));
    }
  };
};

/** The lines of `soundPackets`, read again. */
export const packetsIn = (text) =>
  text
    .split('\n')
    .map((line) => line.split(' '))
    .filter((parts) => parts.length === 6)
    .map(([at, way, source, number, rtp, bytes]) => ({
      at: Number(at),
      way,
      source: Number(source),
      number: Number(number),
      rtp: Number(rtp),
      bytes: Number(bytes),
    }));

/** The time in the sound of each packet since the first, in ms, its clock unwound. */
const timesIn = (packets) =>
  packets.map(({ rtp }) => {
    const since = (rtp - packets[0].rtp + 2 ** 32) % 2 ** 32;
    return (since > 2 ** 31 ? since - 2 ** 32 : since) / 48;
  });

/**
 * Whether a voice goes through these packets: silence soon sends only a few in a second, and the sizes
 * of those before are all the same.
 *
 * @param {{ bytes: number }[]} packets
 */
export const hasVoice = (packets) => {
  const sizes = packets.map(({ bytes }) => bytes);
  return sizes.length >= 100 && Math.max(...sizes) - Math.min(...sizes) >= 20;
};

/**
 * What the server got of one stream of sound around a `press` that turned it off, in ms after that.
 * `voice` is the last packet as large as any there was in the five seconds before: where the
 * microphone is off, what goes out is silence of no voice at all, whose packets are smaller than
 * those of a voice in its pauses. `made` is when that one was, by the time in the sound, and `any`
 * the last packet `until` it was turned on again.
 * `proof` is false where the two cannot be told apart, or a packet is missing from a second before the
 * press on: of those that are `missing` nobody knows what they had in them. One that came `twice`
 * counts as it first came.
 *
 * @param {ReturnType<typeof packetsIn>} packets
 * @param {number} press
 * @param {number} [until]
 */
export const lastSound = (packets, press, until = Infinity) => {
  // One the server missed is sent again under its number, and one can overtake another.
  const first = new Map();
  packets.forEach((one) => {
    const since = (one.number - packets[0].number + 2 ** 16) % 2 ** 16;
    const place = since > 2 ** 15 ? since - 2 ** 16 : since;
    if (!first.has(place)) first.set(place, { ...one, place });
  });
  const once = [...first.values()].sort((a, b) => a.place - b.place);
  const before = once.filter(({ at }) => at > press - 5_000 && at <= press);
  const least = Math.min(...before.map(({ bytes }) => bytes));
  // And the first one after it: between the two nothing may be missing either.
  const end = once.findIndex(({ at }) => at >= until);
  const near = once.slice(0, end < 0 ? undefined : end + 1).filter(({ at }) => at > press - 1_000);
  const missing = near.length > 0 ? near.at(-1).place - near[0].place + 1 - near.length : 0;
  const all = once.filter(({ at }) => at > press - 5_000 && at < until);
  const times = timesIn(all);
  // The packet that took the shortest way tells how the two clocks lie.
  const way = Math.min(...all.map(({ at }, i) => at - times[i]));
  const last = all.findLastIndex(({ bytes }) => bytes >= least);
  const silent = all.slice(last + 1);
  const after = (at) => (at === undefined ? undefined : Math.round(at - press));
  return {
    voice: after(all[last]?.at),
    made: last < 0 ? undefined : after(times[last] + way),
    any: after(all.at(-1)?.at),
    least,
    silence: silent.length > 0 ? Math.max(...silent.map(({ bytes }) => bytes)) : undefined,
    missing,
    twice: packets.length - once.length,
    proof: hasVoice(before) && silent.length >= 5 && missing === 0,
    sizes: all
      .filter(({ at }) => Math.abs(at - press) <= 1_000)
      .map(({ at, bytes }) => `${after(at)}:${bytes}`)
      .join(' '),
  };
};
