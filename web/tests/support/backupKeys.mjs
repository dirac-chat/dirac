// Room keys of a message backup, made by a suite.

import crypto from 'node:crypto';

const unpadded = (bytes) => Buffer.from(bytes).toString('base64').replace(/=+$/, '');
const publicBytes = (key) => key.export({ format: 'der', type: 'spki' }).subarray(-32);
const X25519_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

/**
 * Backup entries for `count` new Megolm sessions spread over `rooms`,
 * encrypted to the backup's `publicKey` as the spec's
 * `m.megolm_backup.v1.curve25519-aes-sha2` says, keyed by room.
 */
export const extraKeys = (publicKey, rooms, count) => {
  const backupKey = crypto.createPublicKey({
    key: Buffer.concat([X25519_PREFIX, Buffer.from(publicKey, 'base64')]),
    format: 'der',
    type: 'spki',
  });
  const ephemeral = crypto.generateKeyPairSync('x25519');
  const shared = crypto.diffieHellman({ privateKey: ephemeral.privateKey, publicKey: backupKey });
  const keys = Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.alloc(1), Buffer.alloc(0), 80));
  const [aesKey, macKey, iv] = [keys.subarray(0, 32), keys.subarray(32, 64), keys.subarray(64)];
  const sessionData = (plaintext) => {
    const cipher = crypto.createCipheriv('aes-256-cbc', aesKey, iv);
    return {
      ephemeral: unpadded(publicBytes(ephemeral.publicKey)),
      ciphertext: unpadded(Buffer.concat([cipher.update(plaintext), cipher.final()])),
      // The MAC of the scheme covers an empty message.
      mac: unpadded(crypto.createHmac('sha256', macKey).digest().subarray(0, 8)),
    };
  };
  const senderKey = unpadded(publicBytes(crypto.generateKeyPairSync('x25519').publicKey));
  const claimed = unpadded(publicBytes(crypto.generateKeyPairSync('ed25519').publicKey));
  const entries = {};
  for (let i = 0; i < count; i += 1) {
    // An exported session: version 1, index 0, a ratchet, its signing key,
    // whose public half is the session's ID.
    const signing = publicBytes(crypto.generateKeyPairSync('ed25519').publicKey);
    const exported = Buffer.concat([
      Buffer.from([1, 0, 0, 0, 0]),
      crypto.randomBytes(128),
      signing,
    ]);
    const room = rooms[i % rooms.length];
    entries[room] ??= { sessions: {} };
    entries[room].sessions[unpadded(signing)] = {
      first_message_index: 0,
      forwarded_count: 0,
      is_verified: false,
      session_data: sessionData(
        JSON.stringify({
          algorithm: 'm.megolm.v1.aes-sha2',
          sender_key: senderKey,
          session_key: unpadded(exported),
          sender_claimed_keys: { ed25519: claimed },
          forwarding_curve25519_key_chain: [],
        })
      ),
    };
  }
  return entries;
};
