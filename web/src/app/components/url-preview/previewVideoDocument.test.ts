import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import parse from 'html-dom-parser';
import { isTag, isText } from 'domhandler';
import { buildPreviewVideoDocument } from './previewVideoDocument';

const videoUrl = 'https://media.example.invalid/clip.mp4';

const inspectPlayer = (html: string) => {
  const [document] = parse(html).filter(isTag);
  const [head, body] = document.children.filter(isTag);
  const [video, script] = body.children.filter(isTag);
  const [source] = video.children.filter(isTag);
  const policy = head.children
    .filter(isTag)
    .find((tag) => tag.attribs['http-equiv'] === 'Content-Security-Policy');
  return { video, source, script, policy };
};

test('keeps URL and type metadata within their source attributes', () => {
  const url = `${videoUrl}?label="wide"&copy;=literal`;
  const type = 'video/mp4; codecs="avc1.42E01E"; label="<wide&copy;>"';
  const player = buildPreviewVideoDocument(url, type);
  assert.ok(player);
  const { video, source, script, policy } = inspectPlayer(player.srcDoc);
  assert.equal(player.sandbox, '');
  assert.deepEqual(video.attribs, { controls: '', playsinline: '', name: 'media' });
  assert.deepEqual(source.attribs, {
    src: `${videoUrl}?label=%22wide%22&copy;=literal`,
    type,
  });
  assert.equal(script, undefined);
  assert.match(policy?.attribs.content ?? '', /default-src 'none'.*media-src http: https:/);
});

test('accepts HTTP media and falls back to MP4 for a missing or invalid type', () => {
  const url = 'http://media.example.invalid/clip.mp4';
  [undefined, ' ', { type: 'video/webm' }].forEach((type) => {
    const player = buildPreviewVideoDocument(url, type);
    assert.ok(player);
    assert.deepEqual(inspectPlayer(player.srcDoc).source.attribs, { src: url, type: 'video/mp4' });
  });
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

test('loops GIF videos without scripts on engines that can seek to loop', () => {
  const player = buildPreviewVideoDocument(videoUrl, 'video/mp4', 'loop');
  assert.ok(player);
  const { video, script, policy } = inspectPlayer(player.srcDoc);
  assert.equal(player.sandbox, 'allow-scripts');
  assert.match(policy?.attribs.content ?? '', /script-src 'none';/);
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
  assert.equal(player.sandbox, 'allow-scripts');
  assert.deepEqual(video.attribs, { autoplay: '', muted: '', playsinline: '', name: 'media' });
  const [scriptText] = script.children.filter(isText);
  const hash = `'sha256-${createHash('sha256').update(scriptText.data).digest('base64')}'`;
  assert.ok(policy?.attribs.content.includes(`script-src ${hash};`));
  const config = JSON.parse(
    readFileSync(new URL('../../../../../src-tauri/tauri.conf.json', import.meta.url), 'utf8')
  );
  assert.ok(
    config.app.security.csp
      .split(';')
      .some(
        (directive: string) =>
          directive.trim().startsWith('script-src ') && directive.includes(hash)
      )
  );
});
