// The web client on a port of its own, for one live suite after another:
//
//   node tests/support/webServer.mjs dev|dist <port>
//
// `dev` is the dev server, which has the harness pages too, with a dependency
// cache of its own: servers that share one rewrite each other's files. `dist`
// shows the production build with the policy it is deployed with.

import path from 'node:path';
import { createServer, preview } from 'vite';

const [kind, port] = process.argv.slice(2);
const address = { host: '127.0.0.1', port: Number(port), strictPort: true };
if (kind === 'dist') {
  await preview({ preview: address });
} else {
  const cacheDir = path.join('node_modules', `.vite-${port}`);
  await (await createServer({ cacheDir, server: address })).listen();
}
console.log(`Listening on ${port}`);
