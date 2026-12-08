const tokenUrl = 'https://oauth2.googleapis.com/token';
const scope = 'https://www.googleapis.com/auth/firebase.messaging';
const timeoutMs = 10_000;
const utf8 = new TextEncoder();

function base64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function jwtPart(value) {
  return base64Url(utf8.encode(JSON.stringify(value)));
}

async function assertion(account, issuedAt) {
  const { client_email, private_key, private_key_id } = account;
  const pkcs8 = private_key.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '');
  const key = await crypto.subtle.importKey(
    'pkcs8', Uint8Array.from(atob(pkcs8), (char) => char.charCodeAt(0)),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'],
  );
  const header = jwtPart({ alg: 'RS256', typ: 'JWT', kid: private_key_id });
  const claims = jwtPart({
    iss: client_email, scope, aud: tokenUrl, iat: issuedAt, exp: issuedAt + 3600,
  });
  const input = `${header}.${claims}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, utf8.encode(input));
  return `${input}.${base64Url(new Uint8Array(signature))}`;
}

export function createFcmClient(fetcher, now) {
  // Cache completed tokens per isolate. In-flight fetches belong to their
  // request's I/O context and are never shared across Workers requests.
  let cached;
  async function getAccess(serviceAccountJson) {
    if (cached && cached.credentials === serviceAccountJson && now() < cached.refreshAt) return cached;
    const account = JSON.parse(serviceAccountJson);
    if (typeof account.project_id !== 'string' || !/^[a-z][a-z0-9-]+$/.test(account.project_id) ||
        typeof account.client_email !== 'string' || typeof account.private_key !== 'string') {
      throw new Error('Invalid service account');
    }
    const started = now();
    const response = await fetcher(tokenUrl, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: await assertion(account, Math.floor(started / 1000)),
      }),
      // Workers refuse 'error' ("use manual and check the status"): a
      // redirect comes back as a response that is not ok.
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('OAuth request failed');
    }
    const { access_token, expires_in } = await response.json();
    if (typeof access_token !== 'string' || !access_token || !Number.isFinite(expires_in) || expires_in <= 0) {
      throw new Error('Invalid OAuth response');
    }
    cached = {
      credentials: serviceAccountJson,
      project: account.project_id,
      token: access_token,
      refreshAt: started + (expires_in - 60) * 1000,
    };
    return cached;
  }

  return {
    getAccess,
    async send(access, message) {
      let response;
      try {
        response = await fetcher(`https://fcm.googleapis.com/v1/projects/${access.project}/messages:send`, {
          method: 'POST',
          headers: { authorization: `Bearer ${access.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ message }),
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        return 'transient';
      }

      if (response.status === 401 && cached === access) cached = undefined;
      if (response.status === 404) {
        const data = await response.json().catch(() => null);
        const details = data?.error?.details;
        if (Array.isArray(details) && details.some((detail) =>
          detail?.['@type'] === 'type.googleapis.com/google.firebase.fcm.v1.FcmError' &&
          detail.errorCode === 'UNREGISTERED')) {
          return 'unregistered';
        }
        return 'permanent';
      }

      // Once FCM acknowledges a send, a failure closing the stream does not
      // turn it into a retryable delivery failure.
      await response.body?.cancel().catch(() => {});
      if (response.ok) return 'delivered';
      if (response.status === 408 || response.status === 429 || response.status >= 500) {
        return 'transient';
      }
      return 'permanent';
    },
  };
}
