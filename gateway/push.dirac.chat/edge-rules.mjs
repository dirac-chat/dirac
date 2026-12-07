import { isDeepStrictEqual } from 'node:util';

const zoneName = 'dirac.chat';
const pushPath = 'http.request.uri.path eq "/_matrix/push/v1/notify"';

export const edgeRules = [
  {
    phase: 'http_request_firewall_custom',
    rule: {
      ref: 'dirac_push_notify_only',
      description: 'Dirac push accepts only the Matrix notify POST',
      expression: `(http.host eq "push.dirac.chat" and not (http.request.method eq "POST" and ${pushPath}))`,
      action: 'block',
      enabled: true,
    },
  },
  {
    phase: 'http_ratelimit',
    rule: {
      ref: 'dirac_push_notify_rate',
      description: 'Rate limit the Matrix notify path',
      // Free rate limiting can match the path, but cannot match the host or method.
      expression: `(${pushPath})`,
      action: 'block',
      enabled: true,
      ratelimit: {
        characteristics: ['cf.colo.id', 'ip.src'],
        period: 10,
        requests_per_period: 60,
        mitigation_timeout: 10,
      },
    },
  },
];

// Cloudflare may include default keys in returned rules. Compare only the
// fields we manage so an unchanged rule does not create another version.
function matches(current, desired) {
  return Object.entries(desired).every(([key, value]) => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      return Boolean(current[key]) && matches(current[key], value);
    }
    return isDeepStrictEqual(current[key], value);
  });
}

export async function applyEdgeRules({ apiToken, accountId, fetcher = globalThis.fetch }) {
  if (!apiToken || !accountId) throw new Error('Cloudflare token and account ID are required');

  // The token permission, as the Cloudflare dashboard names it, that a request needs.
  const permissionFor = (path) => (path.startsWith('/zones?') ? 'Zone > Zone > Read' : 'Zone > Zone WAF > Edit');

  async function request(method, path, body, allowMissing = false) {
    const response = await fetcher(`https://api.cloudflare.com/client/v4${path}`, {
      method,
      headers: { authorization: `Bearer ${apiToken}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (allowMissing && response.status === 404) return null;
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success) {
      const codes = data.errors?.map(({ code }) => code) ?? [];
      const status = `HTTP ${response.status}${codes.length ? `, codes ${codes.join(', ')}` : ''}`;
      // 10000 is an authentication error, 9109 a token without access to the resource.
      if (response.status === 401 || response.status === 403 || codes.includes(10000) || codes.includes(9109)) {
        throw new Error(`Cloudflare refused ${method} (${status}): the API token needs the ${permissionFor(path)} permission on ${zoneName}`);
      }
      throw new Error(`Cloudflare Rulesets API ${method} failed (${status})`);
    }
    return data.result;
  }

  const query = new URLSearchParams({ name: zoneName, 'account.id': accountId });
  const zones = await request('GET', `/zones?${query}`);
  const zone = zones.find(({ name, account }) => name === zoneName && account?.id === accountId);
  if (!zone) {
    throw new Error(`Cloudflare zone ${zoneName} was not found in the configured account, or the API token lacks the ${permissionFor('/zones?')} permission on it`);
  }
  const rulesets = `/zones/${zone.id}/rulesets`;

  for (const { phase, rule } of edgeRules) {
    const entry = await request('GET', `${rulesets}/phases/${phase}/entrypoint`, undefined, true);
    if (!entry) {
      await request('POST', rulesets, { name: 'Dirac push', kind: 'zone', phase, rules: [rule] });
      continue;
    }
    const existing = entry.rules?.find(({ ref }) => ref === rule.ref);
    const rules = `${rulesets}/${entry.id}/rules`;
    // Run before any existing zone skip rule. Keep all other rules in order.
    const moveFirst = phase === 'http_request_firewall_custom' && entry.rules?.[0] !== existing;
    const update = moveFirst ? { ...rule, position: { index: 1 } } : rule;
    if (!existing) await request('POST', rules, update);
    else if (moveFirst || !matches(existing, rule)) await request('PATCH', `${rules}/${existing.id}`, update);
  }
}

if (import.meta.main) {
  try {
    await applyEdgeRules({
      apiToken: process.env.CLOUDFLARE_API_TOKEN,
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    });
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
