// How the Dirac server's image is built and run (backend/host-server).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

/** The services of compose.yaml, by name, each as its own lines. */
function services() {
  const text = read('backend/host-server/compose.yaml').replaceAll('\r\n', '\n');
  const block = text.match(/^services:\n([\s\S]*?)(?=^\S)/m)[1];
  return Object.fromEntries(
    block.split(/^(?= {2}[\w-]+:$)/m).filter((part) => /^ {2}[\w-]+:\n/.test(part)).map((part) => [
      part.match(/[\w-]+/)[0],
      part,
    ])
  );
}

test('each service of the compose file keeps a log of bounded size', () => {
  const found = services();
  assert.deepEqual(Object.keys(found), ['dirac', 'caddy']);
  for (const [name, service] of Object.entries(found)) {
    assert.match(service, /^ {6}options: \{ max-size: \d+m, max-file: "\d+" \}$/m, name);
  }
});
