import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import { htmlToDOM as parse } from 'html-react-parser';
import { isTag, isText } from 'domhandler';
import {
  buildPreviewVideoDocument,
  parsePreviewVideo,
  previewVideoDocument,
} from './previewVideoDocument';

const videoUrl = 'https://media.example.invalid/clip.mp4';

const inspectPlayer = (html: string) => {
  const [document] = parse(html).filter(isTag);
  const [head, body] = document.children.filter(isTag);
  const tags = body.children.filter(isTag);
  const video = tags.find((tag) => tag.name === 'video');
  assert.ok(video);
  const scripts = tags.filter((tag) => tag.name === 'script');
  // The script that tells the page a video failed is in every player; the
  // one returned is the other, where there is one.
  const [failed, script] = scripts;
  // Anything else in the page could lie over the video's own controls.
  const others = tags.filter((tag) => tag.name !== 'video' && tag.name !== 'script');
  const [source] = video.children.filter(isTag);
  const policy = head.children
    .filter(isTag)
    .find((tag) => tag.attribs['http-equiv'] === 'Content-Security-Policy');
  return { video, source, failed, script, others, policy };
};

const repoFile = (path: string) =>
  readFileSync(new URL(`../../../../../${path}`, import.meta.url), 'utf8');

/** Whether the app's own policies (Tauri's and the web deployment's) allow a frame script. */
/** The app page's script-src of the one policy definition (web/page-policy.json). */
const definedAppScripts = (): string => {
  const definition = JSON.parse(repoFile('web/page-policy.json'));
  const sources = (definition.pages.app['script-src'] as string[]).flatMap((source) =>
    source.startsWith('$') ? (definition.hashes[source.slice(1)] as string[]) : [source]
  );
  return `script-src ${sources.join(' ')}`;
};

const nativePoliciesAllow = (hash: string) => {
  const config = JSON.parse(repoFile('src-tauri/tauri.conf.json'));
  const scriptSources = [
    config.app.security.csp as string,
    ...repoFile('web/public/_headers')
      .split('\n')
      .filter((line) => line.trim().startsWith("Content-Security-Policy: frame-ancestors 'none'")),
    definedAppScripts(),
  ];
  return scriptSources.every((policy) =>
    policy
      .split(';')
      .some((directive) => directive.trim().startsWith('script-src ') && directive.includes(hash))
  );
};

const scriptHash = (script: ReturnType<typeof inspectPlayer>['script']) => {
  assert.ok(script);
  const [scriptText] = script.children.filter(isText);
  return `'sha256-${createHash('sha256').update(scriptText.data).digest('base64')}'`;
};

/** Whether the player has the fixed script that reports a failed video, and nothing else may run. */
const reportsFailure = (player: { sandbox: string; srcDoc: string }) => {
  const { failed, policy } = inspectPlayer(player.srcDoc);
  assert.equal(player.sandbox, 'allow-scripts');
  const hash = scriptHash(failed);
  const [scriptText] = (failed?.children ?? []).filter(isText);
  assert.match(scriptText.data, /postMessage\('dirac-preview-video-failed', '\*'\)/);
  assert.match(
    policy?.attribs.content ?? '',
    new RegExp(`script-src ${hash.replace(/[+/]/g, '\\$&')}[ ;]`)
  );
  assert.ok(nativePoliciesAllow(hash));
};

test('keeps URL and type metadata within their source attributes', () => {
  const url = `${videoUrl}?label="wide"&copy;=literal`;
  const type = 'video/mp4; codecs="avc1.42E01E"; label="<wide&copy;>"';
  const player = buildPreviewVideoDocument(url, type);
  assert.ok(player);
  const { video, source, script, policy } = inspectPlayer(player.srcDoc);
  reportsFailure(player);
  assert.deepEqual(video.attribs, { controls: '', playsinline: '', name: 'media' });
  assert.deepEqual(source.attribs, {
    src: `${videoUrl}?label=%22wide%22&copy;=literal`,
    type,
  });
  assert.equal(script, undefined);
  assert.match(policy?.attribs.content ?? '', /default-src 'none'.*media-src http: https:/);
});

test("accepts HTTP media, and takes a missing type from a video file's name", () => {
  const url = 'http://media.example.invalid/clip.mp4';
  [undefined, ' ', { type: 'video/webm' }].forEach((type) => {
    const player = buildPreviewVideoDocument(url, type);
    assert.ok(player);
    assert.deepEqual(inspectPlayer(player.srcDoc).source.attribs, { src: url, type: 'video/mp4' });
  });
  [
    ['https://media.example.invalid/clip.WEBM?x=1', 'video/webm'],
    ['https://media.example.invalid/a/clip.mov', 'video/quicktime'],
    ['https://media.example.invalid/clip.m4v#t=2', 'video/mp4'],
  ].forEach(([address, type]) => {
    const player = buildPreviewVideoDocument(address, undefined);
    assert.ok(player, address);
    assert.equal(inspectPlayer(player.srcDoc).source.attribs.type, type, address);
  });
});

test('gives no player for what is not a video file', () => {
  // A page of a player of its own, Flash, a picture, a stream no player
  // plays: the card shows its picture instead.
  [
    'text/html',
    'TEXT/HTML; charset=utf-8',
    'application/x-shockwave-flash',
    'image/jpeg',
    'application/x-mpegURL',
    'video',
    'video/',
  ].forEach((type) => {
    assert.equal(buildPreviewVideoDocument(videoUrl, type), null, type);
  });
  // No type, and no video file's name: an embed page, as like as not.
  [
    'https://www.example.invalid/embed/a1b2c3',
    'https://player.example.invalid/video/12345',
    'https://media.example.invalid/clip.html',
    'https://media.example.invalid/clip.mp4/',
  ].forEach((address) => {
    assert.equal(buildPreviewVideoDocument(address, undefined), null, address);
    assert.equal(buildPreviewVideoDocument(address, ''), null, address);
  });
  assert.ok(buildPreviewVideoDocument(videoUrl, 'video/webm; codecs="vp9"'));
});

test('resolves a network-path media reference to HTTPS', () => {
  const player = buildPreviewVideoDocument('//media.example.invalid/clip.mp4', 'video/mp4');
  assert.ok(player);
  assert.equal(inspectPlayer(player.srcDoc).source.attribs.src, videoUrl);
});

test('rejects non-HTTP(S), relative and non-string video sources', () => {
  [
    'data:video/mp4,',
    'javascript:', // eslint-disable-line no-script-url -- rejected URL input
    'blob:https://media.example.invalid/video',
    'file:///video.mp4',
    '/video.mp4',
    { url: videoUrl },
  ].forEach((url) => {
    assert.equal(buildPreviewVideoDocument(url, 'video/mp4'), null);
  });
});

test('loops GIF videos with no script but the failure report on engines that seek to loop', () => {
  const player = buildPreviewVideoDocument(videoUrl, 'video/mp4', 'loop');
  assert.ok(player);
  const { video, script } = inspectPlayer(player.srcDoc);
  reportsFailure(player);
  assert.deepEqual(video.attribs, {
    autoplay: '',
    muted: '',
    playsinline: '',
    loop: '',
    name: 'media',
  });
  assert.equal(script, undefined);
});

test('allows only the fixed GIF restart script in the opaque WebKit player', () => {
  const player = buildPreviewVideoDocument(videoUrl, 'video/mp4', 'restart');
  assert.ok(player);
  const { video, script, policy } = inspectPlayer(player.srcDoc);
  reportsFailure(player);
  assert.deepEqual(video.attribs, { autoplay: '', muted: '', playsinline: '', name: 'media' });
  const hash = scriptHash(script);
  assert.match(policy?.attribs.content ?? '', /script-src '[^']+' '[^']+';/);
  assert.ok(policy?.attribs.content.includes(` ${hash};`));
  assert.ok(nativePoliciesAllow(hash));
  // A frame's classic scripts share one scope: a name declared in both would
  // stop the second from running at all.
  const texts = [inspectPlayer(player.srcDoc).failed, script].map(
    (tag) => (tag?.children ?? []).filter(isText)[0].data
  );
  assert.doesNotThrow(() => new vm.Script(texts.join('\n')));
});

const poster = 'https://pictures.example.invalid/still.jpg?size=large&kind="wide"';

test("shows a still image under the video's own controls, with nothing over them", () => {
  const player = buildPreviewVideoDocument(videoUrl, 'video/mp4', 'controls', poster);
  assert.ok(player);
  const { video, script, others, policy } = inspectPlayer(player.srcDoc);
  assert.equal(
    video.attribs.poster,
    'https://pictures.example.invalid/still.jpg?size=large&kind=%22wide%22'
  );
  assert.deepEqual(others, []);
  assert.equal(script, undefined);
  reportsFailure(player);
  assert.match(policy?.attribs.content ?? '', /img-src http: https: data:/);
});

test('takes a picture the page fetched as a data URL', () => {
  const still = 'data:image/png;base64,iVBORw0KGgo=';
  const player = buildPreviewVideoDocument(videoUrl, 'video/mp4', 'controls', still);
  assert.ok(player);
  assert.equal(inspectPlayer(player.srcDoc).video.attribs.poster, still);
});

test('leaves the player as it was without a usable still image', () => {
  [
    null,
    '',
    'javascript:alert(1)', // eslint-disable-line no-script-url -- rejected URL input
    'blob:https://pictures.example.invalid/still',
    'data:text/html;base64,PGI+',
    'data:image/svg+xml,<svg onload="x"/>',
    '/still.jpg',
  ].forEach((still) => {
    const player = buildPreviewVideoDocument(videoUrl, 'video/mp4', 'controls', still);
    assert.ok(player);
    const { video, script, others } = inspectPlayer(player.srcDoc);
    assert.equal(video.attribs.poster, undefined, String(still));
    assert.deepEqual(others, []);
    assert.equal(script, undefined);
    reportsFailure(player);
  });
});

test('shows a GIF its still image, as it plays by itself', () => {
  (['loop', 'restart'] as const).forEach((playback) => {
    const player = buildPreviewVideoDocument(videoUrl, 'video/mp4', playback, poster);
    assert.ok(player);
    const { video, others, script } = inspectPlayer(player.srcDoc);
    assert.ok(video.attribs.poster);
    assert.deepEqual(others, []);
    if (playback === 'loop') assert.equal(script, undefined);
    else assert.ok(nativePoliciesAllow(scriptHash(script)));
  });
});

test('plays at once, with its controls, a video the reader pressed play on', () => {
  const video = parsePreviewVideo(videoUrl, 'video/mp4');
  assert.ok(video);
  const waiting = previewVideoDocument(video);
  assert.equal(inspectPlayer(waiting.srcDoc).video.attribs.autoplay, undefined);
  assert.doesNotMatch(waiting.allow, /autoplay/);
  const started = previewVideoDocument(video, null, true);
  const { video: element } = inspectPlayer(started.srcDoc);
  assert.deepEqual(element.attribs, {
    controls: '',
    autoplay: '',
    playsinline: '',
    name: 'media',
  });
  assert.match(started.allow, /^autoplay \*; /);
  reportsFailure(started);
});
