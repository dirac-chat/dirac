import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { applyEdgeRules, edgeRules } from './edge-rules.mjs';

const directory = '/client/v4/zones/test-zone/rulesets';
const [custom, rate] = edgeRules;
const account = { apiToken: 'test-secret', accountId: 'test-account' };

function mockApi(entries) {
  const writes = [];
  const fetcher = async (value, { method, headers, body }) => {
    const { pathname, searchParams } = new URL(value);
    assert.equal(headers.authorization, 'Bearer test-secret');
    if (method !== 'GET') {
      writes.push({ method, pathname, body: JSON.parse(body) });
      return Response.json({ success: true });
    }
    if (pathname === '/client/v4/zones') {
      assert.equal(searchParams.get('name'), 'dirac.chat');
      assert.equal(searchParams.get('account.id'), account.accountId);
      return Response.json({
        success: true,
        result: [{ name: 'dirac.chat', id: 'test-zone', account: { id: account.accountId } }],
      });
    }
    const phase = pathname.split('/').at(-2);
    const entry = entries[phase];
    return entry ? Response.json({ success: true, result: entry }) : new Response(null, { status: 404 });
  };
  return { writes, fetcher };
}

test('creates filter and rate-limit rules in their Cloudflare phases on an empty zone', async () => {
  const { writes, fetcher } = mockApi({});
  await applyEdgeRules({ ...account, fetcher });
  assert.equal(writes.length, 2);
  assert.deepEqual(writes.map(({ body }) => body.phase), [
    'http_request_firewall_custom', 'http_ratelimit',
  ]);
  assert(writes.every(({ method, pathname, body }) =>
    method === 'POST' && pathname === directory && body.kind === 'zone'));
  const [filter, limiter] = writes.map(({ body }) => body.rules[0]);
  assert.equal(filter.expression,
    '(http.host eq "push.dirac.chat" and not (http.request.method eq "POST" and http.request.uri.path eq "/_matrix/push/v1/notify"))');
  assert.equal(limiter.expression, '(http.request.uri.path eq "/_matrix/push/v1/notify")');
  assert.equal(filter.action, 'block');
  assert.equal(limiter.action, 'block');
  assert.deepEqual(limiter.ratelimit, {
    characteristics: ['cf.colo.id', 'ip.src'], period: 10, requests_per_period: 60, mitigation_timeout: 10,
  });
});

test('patches and positions only its own rule and leaves an aligned rate limit alone', async () => {
  const { writes, fetcher } = mockApi({
    [custom.phase]: { id: 'filter', rules: [
      { id: 'existing', ref: 'other_rule', action: 'skip' },
      { ...custom.rule, id: 'rule-to-update', expression: 'false' },
    ] },
    [rate.phase]: { id: 'limiter', rules: [
      { ...rate.rule, id: 'same-rule', ratelimit: { ...rate.rule.ratelimit, requests_to_origin: false } },
    ] },
  });
  await applyEdgeRules({ ...account, fetcher });
  assert.deepEqual(writes, [{
    method: 'PATCH',
    pathname: directory + '/filter/rules/rule-to-update',
    body: { ...custom.rule, position: { index: 1 } },
  }]);
});

test('adds its own rule ahead of existing zone rules without replacing them', async () => {
  const { writes, fetcher } = mockApi({
    [custom.phase]: { id: 'filter', rules: [{ id: 'existing' }] },
    [rate.phase]: { id: 'limiter', rules: [{ ...rate.rule, id: 'same-rule' }] },
  });
  await applyEdgeRules({ ...account, fetcher });
  assert.deepEqual(writes, [{
    method: 'POST',
    pathname: directory + '/filter/rules',
    body: { ...custom.rule, position: { index: 1 } },
  }]);
});

test('a full Free rate-limit slot stops deployment without replacing its existing rule', async () => {
  const { writes, fetcher } = mockApi({
    [custom.phase]: { id: 'filter', rules: [{ ...custom.rule, id: 'same-rule' }] },
    [rate.phase]: { id: 'limiter', rules: [{ id: 'existing', ref: 'another-service' }] },
  });
  const full = async (url, init) => {
    const response = await fetcher(url, init);
    if (init.method === 'POST') {
      return Response.json({ success: false, errors: [{ code: 1234 }] }, { status: 400 });
    }
    return response;
  };
  await assert.rejects(applyEdgeRules({ ...account, fetcher: full }), /HTTP 400, codes 1234/);
  assert.deepEqual(writes, [{ method: 'POST', pathname: directory + '/limiter/rules', body: rate.rule }]);
});

test('a refused token names the permission it lacks', async () => {
  const { fetcher } = mockApi({});
  const refuse = (match) => async (url, init) => {
    if (match(new URL(url).pathname, init.method)) {
      return Response.json({ success: false, errors: [{ code: 10000 }] }, { status: 403 });
    }
    return fetcher(url, init);
  };
  await assert.rejects(applyEdgeRules({ ...account, fetcher: refuse((path) => path.endsWith('/entrypoint')) }),
    /HTTP 403, codes 10000\): the API token needs the Zone > Zone WAF > Edit permission on dirac\.chat/);
  await assert.rejects(applyEdgeRules({ ...account, fetcher: refuse((path) => path === '/client/v4/zones') }),
    /needs the Zone > Zone > Read permission on dirac\.chat/);
  const hidden = async (url, init) => (new URL(url).pathname === '/client/v4/zones'
    ? Response.json({ success: true, result: [] }) : fetcher(url, init));
  await assert.rejects(applyEdgeRules({ ...account, fetcher: hidden }),
    /not found in the configured account, or the API token lacks the Zone > Zone > Read permission on it/);
});

test('tests the secret binding in a dry run and pins every deploy action', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/gateway.yml', import.meta.url), 'utf8');
  const [testJob, deployJob] = workflow.split(/^  deploy:$/m);
  assert.match(testJob, /wrangler@4\.146\.0 deploy --dry-run --secrets-file/);
  assert.match(testJob, /env\.FCM_SERVICE_ACCOUNT_JSON/);
  assert.doesNotMatch(testJob, /secrets\./);
  const uses = [...deployJob.matchAll(/uses: (\S+)@(\S+)/g)];
  assert(uses.length >= 2);
  for (const [, , ref] of uses) assert.match(ref, /^[a-f0-9]{40}$/);
});

test('deployment instructions specify the dedicated FCM role and keep the default admin key out', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(readme, /dedicated service account for the gateway/);
  assert.match(readme, /roles\/firebasecloudmessaging\.admin/);
  assert.match(readme, /default Firebase Admin SDK key out of the\s+workflow/);
});
