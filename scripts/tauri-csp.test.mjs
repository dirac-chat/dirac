import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { inlineStyleRefusal, parseCsp, tauriModifies, tauriPagePolicy } from './tauri-csp.mjs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const security = JSON.parse(read('src-tauri/tauri.conf.json')).app.security;
const page = read('web/index.html');
const player = read('web/src/app/components/url-preview/previewVideoDocument.ts');

/** The policy the web deployment sends with its pages (web/public/_headers). */
const webPolicy = () => {
  const lines = read('web/public/_headers').split('\n');
  const rule = lines.indexOf('/*');
  const header = lines
    .slice(rule + 1)
    .find((line) => line.trim().startsWith('Content-Security-Policy:'));
  assert.ok(header, 'no policy for /* in web/public/_headers');
  return parseCsp(header.trim().slice('Content-Security-Policy:'.length));
};

test("the apps' pages allow the inline styles their frames and libraries bring", () => {
  // The players of link preview videos are srcdoc frames with a <style> of
  // their own, and a srcdoc frame takes its parent's policy: with a
  // style-src nonce, Android showed a white frame and no video.
  assert.match(player, /srcDoc:[\s\S]*<style>/);
  assert.equal(inlineStyleRefusal(tauriPagePolicy(security, page)), null);
  assert.equal(inlineStyleRefusal(webPolicy()), null);
});

test('an inline style in index.html would refuse them without the exemption', () => {
  // What alpha.2 to alpha.7 sent: Tauri gave index.html's <style> a nonce.
  assert.match(page, /<style>/);
  const unexempted = { ...security, dangerousDisableAssetCspModification: undefined };
  assert.match(inlineStyleRefusal(tauriPagePolicy(unexempted, page)) ?? '', /nonce/);
});

test('Tauri still adds the hashes of inline scripts, and nothing loosens script-src', () => {
  assert.equal(tauriModifies(security, 'script-src'), true);
  const scripts = tauriPagePolicy(security, page).get('script-src') ?? [];
  assert.ok(!scripts.includes("'unsafe-inline'"));
  assert.ok(!scripts.includes("'unsafe-eval'"));
  const inlineScripts = page.match(/<script(?![^>]*\ssrc=)[^>]*>/g) ?? [];
  assert.equal(scripts.filter((source) => source.startsWith("'sha256-")).length >= 2, true);
  assert.equal(inlineScripts.length, 2);
  assert.equal(parseCsp(security.csp).get('object-src')?.join(' '), "'none'");
});

test('the model follows what Tauri does', () => {
  const html = '<style>a{}</style><script>x()</script><script src="/a.js"></script>';
  const policy = tauriPagePolicy({ csp: "script-src 'self'; style-src 'unsafe-inline'" }, html);
  assert.deepEqual(policy.get('style-src'), ["'unsafe-inline'", "'self'", "'nonce-…'"]);
  assert.equal(policy.get('script-src')?.length, 2);
  assert.match(inlineStyleRefusal(policy) ?? '', /turns its 'unsafe-inline' off/);
  const exempt = tauriPagePolicy(
    { csp: "script-src 'self'", dangerousDisableAssetCspModification: ['style-src'] },
    html
  );
  assert.equal(exempt.has('style-src'), false);
  assert.equal(exempt.get('script-src')?.length, 2);
  assert.equal(inlineStyleRefusal(exempt), null);
  assert.equal(tauriModifies({ dangerousDisableAssetCspModification: true }, 'script-src'), false);
  assert.match(inlineStyleRefusal(parseCsp("default-src 'self'")) ?? '', /no 'unsafe-inline'/);
  assert.equal(inlineStyleRefusal(parseCsp("style-src 'self' 'unsafe-inline'")), null);
});
