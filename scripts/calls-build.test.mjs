import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { IOS_CALLS, RELEASED_CALLS, callsOf, callsProblem, iosCallsProblem } from './calls-build.mjs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

/** An app with these calls for each architecture. */
const app = (architectures, prefix = '', code = 'PeerConnection was disposed') => {
  const files = Object.entries(architectures).flatMap(([architecture, has]) => [
    [
      `${prefix}lib/${architecture}/libdirac_lib.so`,
      Buffer.from(
        `\0code\0${
          has.includes('element') ? '/public/element-call/assets/index.js' : '/assets/index.js'
        }\0`
      ),
    ],
    ...(has.includes('own')
      ? [[`${prefix}lib/${architecture}/liblkjingle_peerconnection_so.so`, Buffer.from('media')]]
      : []),
  ]);
  const byName = new Map([...files, [`${prefix}classes2.dex`, Buffer.from(`\0${code}\0`)]]);
  return { names: [...byName.keys()], read: (name) => byName.get(name) };
};

test('a build says nothing, or one of the two', () => {
  assert.equal(callsOf({}), 'element');
  assert.equal(callsOf({ DIRAC_CALLS: '' }), 'element');
  assert.equal(callsOf({ DIRAC_CALLS: 'own' }), 'own');
  assert.throws(() => callsOf({ DIRAC_CALLS: 'both' }), /must be/);
});

test('an app has exactly the calls it was to have, in an APK and a bundle', () => {
  ['', 'base/'].forEach((prefix) => {
    ['element', 'own'].forEach((calls) => {
      const built = app({ 'arm64-v8a': [calls], 'armeabi-v7a': [calls] }, prefix);
      assert.equal(callsProblem(built, calls), undefined);
      assert.match(callsProblem(built, calls === 'own' ? 'element' : 'own'), /not "/);
    });
  });
});

test('an app with both calls or none is refused, also for one architecture alone', () => {
  assert.match(callsProblem(app({ x86_64: ['element', 'own'] }), 'element'), /both/);
  assert.match(callsProblem(app({ x86_64: [] }), 'own'), /no calls/);
  const uneven = app({ 'arm64-v8a': ['element'], 'armeabi-v7a': ['element', 'own'] });
  assert.match(callsProblem(uneven, 'element'), /armeabi-v7a.*both/);
  assert.match(
    callsProblem({ names: ['classes.dex'], read: () => undefined }, 'own'),
    /no library/
  );
});

test('an app with its own calls has the guard of its peer connections', () => {
  assert.match(callsProblem(app({ x86_64: ['own'] }, '', ''), 'own'), /lacks its guard/);
  assert.equal(callsProblem(app({ x86_64: ['element'] }, '', ''), 'element'), undefined);
});

test('an iOS app has exactly the calls it was to have, with all they load', () => {
  const ios = (text, ...frameworks) => ({
    program: Buffer.from(`\0${text}\0`),
    has: (path) => frameworks.some((name) => path === `Frameworks/${name}.framework/${name}`),
  });
  const [page, own] = ['/public/element-call/assets/index.js', IOS_CALLS.toString()];
  const both = ['LiveKitWebRTC', 'RustLiveKitFFI'];
  assert.equal(iosCallsProblem(ios(page), 'element'), undefined);
  assert.equal(iosCallsProblem(ios(own, ...both), 'own'), undefined);
  assert.match(iosCallsProblem(ios(page), 'own'), /not "own"/);
  assert.match(iosCallsProblem(ios(own, ...both), 'element'), /not "element"/);
  assert.match(iosCallsProblem(ios(page, ...both), 'element'), /both/);
  assert.match(iosCallsProblem(ios(''), 'own'), /no calls/);
  assert.match(iosCallsProblem(ios('', ...both), 'own'), /lacks the Swift part/);
  assert.match(iosCallsProblem(ios(own, 'LiveKitWebRTC'), 'own'), /lacks RustLiveKitFFI/);
  const swift = 'src-tauri/plugins/tauri-plugin-own-calls/ios/Sources/OwnCall.swift';
  assert.ok(read(swift).includes(IOS_CALLS.toString()));
});

test('a release has the released calls, and nothing in its workflow says otherwise', () => {
  assert.equal(RELEASED_CALLS, 'element');
  const release = read('.github/workflows/release.yml');
  assert.doesNotMatch(release, /DIRAC_CALLS|own-calls|--calls/);
  assert.match(release, /check-android-apk\.mjs "\$APK"/);
  assert.match(release, /check-android-apk\.mjs "\$AAB"/);
});
