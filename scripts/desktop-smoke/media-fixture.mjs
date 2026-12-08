import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { png } from '../../web/tests/support/homeserver.mjs';

export const previewTitle = 'Smoke Link Preview';

export async function provisionMedia(owner, peer, room, platform) {
  const info = { w: 64, h: 64, mimetype: 'image/png' };
  const upload = (color) => peer.upload(png(64, color));
  const [image, memberAvatar, roomAvatar, emoji, preview] = await Promise.all([
    upload([140, 50, 20]), upload([80, 120, 200]), upload([0, 130, 100]),
    upload([240, 150, 40]), upload([20, 40, 120]),
  ]);
  await peer.put(`/profile/${encodeURIComponent(peer.userId)}/displayname`, {
    displayname: 'Smoke Media Peer',
  });
  await peer.setAvatar(memberAvatar);
  await owner.setState(room, 'm.room.avatar', '', { url: roomAvatar, info });
  await owner.setState(room, 'im.ponies.room_emotes', 'smoke', {
    pack: { display_name: 'Smoke pack', usage: ['emoticon'] },
    images: { smoke_comet: { url: emoji, body: 'smoke_comet', info } },
  });
  await peer.sendEvent(room, 'm.room.message', {
    msgtype: 'm.image', body: 'Smoke image.png', url: image, info,
  });
  await peer.sendEvent(room, 'm.room.message', {
    msgtype: 'm.text', body: ':smoke_comet:', format: 'org.matrix.custom.html',
    formatted_body: `<img data-mx-emoticon src="${emoji}" alt="smoke_comet" title="smoke_comet" />`,
  });
  const previewUrl = `https://example.com/desktop-smoke-${platform}`;
  await peer.send(room, previewUrl);

  // The downloaded attachment is real Matrix v2 ciphertext. Seed its file
  // descriptor directly to isolate media decryption from room-key exchange.
  const key = randomBytes(32);
  const iv = Buffer.concat([randomBytes(8), Buffer.alloc(8)]);
  const cipher = createCipheriv('aes-256-ctr', key, iv);
  const bytes = Buffer.concat([cipher.update(png(64, [10, 170, 250])), cipher.final()]);
  const ciphertext = await peer.upload(bytes, 'application/octet-stream');
  const vaultName = `Desktop Vault ${platform}`;
  const vault = await owner.createRoom({
    name: vaultName, preset: 'private_chat', invite: [peer.userId],
    initial_state: [{ type: 'm.room.encryption', state_key: '',
      content: { algorithm: 'm.megolm.v1.aes-sha2' } }],
  });
  await peer.join(vault);
  await peer.sendEvent(vault, 'm.room.message', {
    msgtype: 'm.image', body: 'Smoke encrypted.png', info,
    file: {
      v: 'v2', url: ciphertext, iv: iv.toString('base64').replace(/=+$/, ''),
      key: { kty: 'oct', alg: 'A256CTR', ext: true, key_ops: ['encrypt', 'decrypt'], k: key.toString('base64url') },
      hashes: { sha256: createHash('sha256').update(bytes).digest('base64').replace(/=+$/, '') },
    },
  });
  const mediaIds = Object.fromEntries(Object.entries({
    image, memberAvatar, roomAvatar, emoji, preview, encryptedImage: ciphertext,
  }).map(([label, mxc]) => [mxc.split('/').at(-1), label]));
  return { preview, previewUrl, vault, vaultName, mediaIds };
}
