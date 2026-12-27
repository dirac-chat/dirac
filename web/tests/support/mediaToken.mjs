// Tokens for a LiveKit server of a test, whose key and secret are the test's own.

import { createHmac } from 'node:crypto';

const encode = (data) => Buffer.from(JSON.stringify(data)).toString('base64url');

/** What a participant of `room` may do. */
const takesPart = (room) => ({
  room,
  roomJoin: true,
  roomCreate: true,
  canPublish: true,
  canSubscribe: true,
  canPublishData: true,
});

/**
 * A token of the LiveKit server that knows `key` and `secret`, as LiveKit documents it: to take
 * part in `room`, or to do what `video` says.
 *
 * @param {{ key: string, secret: string, identity: string, room?: string,
 *   video?: Record<string, unknown>, now?: number }} given
 */
export const roomToken = ({
  key,
  secret,
  identity,
  room,
  video = takesPart(room),
  now = Math.floor(Date.now() / 1000),
}) => {
  const said = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
    iss: key,
    sub: identity,
    nbf: now - 5,
    exp: now + 3_600,
    video,
  })}`;
  return `${said}.${createHmac('sha256', secret).update(said).digest('base64url')}`;
};
