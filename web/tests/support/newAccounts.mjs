// New accounts on a Synapse whose registration shared secret is known, which
// lets it register them whatever its rules for others are.

import { createHmac, randomBytes } from 'node:crypto';

const post = async (url, body, token) => {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const answer = await response.json();
  if (!response.ok) throw new Error(`${response.status} ${JSON.stringify(answer)}`);
  return answer;
};

/** What proves to Synapse that whoever registers this account knows the secret. */
export const registrationMac = (secret, { nonce, user, password }) =>
  createHmac('sha1', secret).update([nonce, user, password, 'notadmin'].join('\0')).digest('hex');

/** Registers `count` accounts that no device is signed in to. */
export const newAccounts = (homeserver, secret, count) =>
  Promise.all(
    Array.from({ length: count }, async () => {
      const user = `suite-${randomBytes(6).toString('hex')}`;
      const password = randomBytes(16).toString('hex');
      const { nonce } = await (await fetch(`${homeserver}/_synapse/admin/v1/register`)).json();
      const { access_token: token } = await post(`${homeserver}/_synapse/admin/v1/register`, {
        nonce,
        username: user,
        password,
        admin: false,
        mac: registrationMac(secret, { nonce, user, password }),
      });
      // Registering signed a device in.
      await post(`${homeserver}/_matrix/client/v3/logout`, {}, token);
      return { user, password };
    })
  );
