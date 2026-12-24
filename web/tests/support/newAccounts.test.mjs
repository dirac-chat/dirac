import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { newAccounts, registrationMac } from './newAccounts.mjs';

test('the proof is over the nonce, the name, the password and that no admin is asked for', () => {
  assert.equal(
    registrationMac('secret', { nonce: 'nonce', user: 'user', password: 'password' }),
    'c1f0d90d291fd4e72d1a2b0f7115902c4a0348eb'
  );
});

test('accounts are registered with the secret, and nobody stays signed in to them', async (t) => {
  const asked = [];
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    asked.push({ url: request.url, token: request.headers.authorization, body });
    const answer = request.method === 'GET' ? { nonce: 'once' } : { access_token: 'signed-in' };
    response.end(JSON.stringify(answer));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  t.after(() => server.close());
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  const accounts = await newAccounts(`http://127.0.0.1:${port}`, 'secret', 2);
  assert.equal(new Set(accounts.map(({ user }) => user)).size, 2);
  const registered = asked.filter(({ url, body }) => url.startsWith('/_synapse') && body);
  registered
    .map(({ body }) => JSON.parse(body))
    .forEach(({ mac, username: user, password, nonce, admin }) => {
      assert.equal(mac, registrationMac('secret', { nonce, user, password }));
      assert.equal(admin, false);
    });
  assert.equal(registered.length, 2);
  const left = asked.filter(({ url }) => url === '/_matrix/client/v3/logout');
  assert.deepEqual(
    left.map(({ token }) => token),
    ['Bearer signed-in', 'Bearer signed-in']
  );
});
