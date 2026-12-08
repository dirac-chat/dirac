// Use the shipped frontend with a closed loopback port as its initial homeserver.
// This config is written into the smoke artifact only.
import { readFileSync, writeFileSync } from 'node:fs';
import { beforeBuild } from '../before-build.mjs';
import { macDiscoveryUrl } from './mac-discovery.mjs';

beforeBuild();
writeFileSync(new URL('../../web/dist/config.json', import.meta.url), JSON.stringify({
  displayName: 'Dirac',
  defaultHomeserver: 0,
  homeserverList: [process.platform === 'darwin' ? macDiscoveryUrl : 'http://127.0.0.1:1'],
  allowCustomHomeservers: true,
  hashRouter: { enabled: true, basename: '/' },
}));

if (process.platform === 'darwin') {
  const script = readFileSync(new URL('./media-probe.mjs', import.meta.url), 'utf8');
  writeFileSync(new URL('../../web/dist/desktop-smoke-media.js', import.meta.url),
    script + '\nexposeMediaDimensions();\n');
  const html = new URL('../../web/dist/index.html', import.meta.url);
  writeFileSync(html, readFileSync(html, 'utf8').replace('</body>',
    '<script type="module" src="/desktop-smoke-media.js"></script></body>'));
}
