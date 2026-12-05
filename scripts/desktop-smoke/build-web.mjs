// Use the shipped frontend with a closed loopback port as its initial homeserver.
// This config is written into the smoke artifact only.
import { writeFileSync } from 'node:fs';
import { beforeBuild } from '../before-build.mjs';

beforeBuild();
writeFileSync(new URL('../../web/dist/config.json', import.meta.url), JSON.stringify({
  displayName: 'Dirac',
  defaultHomeserver: 0,
  homeserverList: ['http://127.0.0.1:1'],
  allowCustomHomeservers: true,
  hashRouter: { enabled: true, basename: '/' },
}));
