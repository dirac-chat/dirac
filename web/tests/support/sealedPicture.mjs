// A file encrypted as a client encrypts an attachment, and a picture sent so
// without a thumbnail.

import { createCipheriv, createHash, randomBytes } from 'node:crypto';

const unpadded = (bytes) => bytes.toString('base64').replace(/=+$/, '');

/**
 * Uploads `bytes` encrypted, as `sender`, and answers the `file` of the
 * message that carries it.
 */
export const sealedFile = async (sender, bytes) => {
  const key = randomBytes(32);
  const iv = Buffer.concat([randomBytes(8), Buffer.alloc(8)]);
  const cipher = createCipheriv('aes-256-ctr', key, iv);
  const sealed = Buffer.concat([cipher.update(bytes), cipher.final()]);
  const url = await sender.upload(sealed, 'application/octet-stream');
  return {
    v: 'v2',
    url,
    key: {
      kty: 'oct',
      alg: 'A256CTR',
      ext: true,
      key_ops: ['encrypt', 'decrypt'],
      k: key.toString('base64url'),
    },
    iv: unpadded(iv),
    hashes: { sha256: unpadded(createHash('sha256').update(sealed).digest()) },
  };
};

/**
 * Uploads `picture` encrypted, as `sender`, and answers the content of the
 * message that shows it, which gives its `size` in pixels.
 */
export const sealedPicture = async (sender, picture, size, body) => ({
  msgtype: 'm.image',
  body,
  file: await sealedFile(sender, picture),
  info: { mimetype: 'image/png', w: size, h: size, size: picture.length },
});
