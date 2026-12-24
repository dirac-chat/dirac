import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareTools, RUNTIME, TAURI_CLI, TOOLS, toolsFolder } from './prepare-appimage-tools.mjs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

async function site(t) {
  const asked = [];
  const server = createServer((request, response) => {
    asked.push(request.url);
    // The first answer of a busy server.
    if (request.url === '/busy' && asked.filter((url) => url === '/busy').length === 1) {
      response.writeHead(503).end();
      return;
    }
    response.end(`file ${request.url}`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = mkdtempSync(join(tmpdir(), 'dirac-appimage-'));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  const tool = (name, path) => ({
    name,
    url: `http://127.0.0.1:${server.address().port}${path}`,
    sha256: createHash('sha256').update(`file ${path}`).digest('hex'),
  });
  return { folder: join(dir, 'tauri'), tool };
}

test('the AppImage tools are written as programs once every file is the expected one', async (t) => {
  const { folder, tool } = await site(t);
  const runtime = await prepareTools(folder, [tool('AppRun-x86_64', '/a'), tool(RUNTIME, '/busy')], 1);
  assert.equal(runtime, join(folder, RUNTIME));
  assert.equal(readFileSync(runtime, 'utf8'), 'file /busy');
  assert.equal(readFileSync(join(folder, 'AppRun-x86_64'), 'utf8'), 'file /a');
  if (process.platform !== 'win32') assert.equal(statSync(runtime).mode & 0o111, 0o111);
});

test('a tool with another SHA-256 stops the build before any tool is in place', async (t) => {
  const { folder, tool } = await site(t);
  const other = { ...tool('linuxdeploy.AppImage', '/b'), sha256: '0'.repeat(64) };
  await assert.rejects(prepareTools(folder, [tool('AppRun-x86_64', '/a'), other], 1), /has the SHA-256 .*, expected 0+$/);
  assert.equal(existsSync(folder), false);
});

test('every AppImage tool has a fixed version, for the Tauri CLI in use', () => {
  // After an update of the CLI, compare the list with its prepare_tools.
  assert.equal(JSON.parse(read('package.json')).devDependencies['@tauri-apps/cli'], TAURI_CLI);
  assert.deepEqual(TOOLS.map(({ name }) => name), [
    'AppRun-x86_64', 'linuxdeploy-07333c6-x86_64.AppImage', 'linuxdeploy-plugin-appimage.AppImage', RUNTIME,
  ]);
  for (const { url, sha256 } of TOOLS) {
    assert.match(sha256, /^[0-9a-f]{64}$/);
    assert.doesNotMatch(url, /\/(?:continuous|latest|master|main)\//);
  }
  assert.equal(toolsFolder({ XDG_CACHE_HOME: '/cache' }), '/cache/tauri');
  assert.ok(toolsFolder({}).endsWith(join('.cache', 'tauri')));
});

test('every workflow that makes an AppImage prepares its tools before the build', () => {
  const step = "      - name: Prepare the AppImage tools\n        if: matrix.name == 'linux'\n        run: node scripts/prepare-appimage-tools.mjs\n";
  const folder = new URL('../.github/workflows/', import.meta.url);
  const making = readdirSync(folder).filter((name) => /\*\.AppImage/.test(readFileSync(new URL(name, folder), 'utf8')));
  assert.deepEqual(making, ['release.yml', 'test-builds.yml']);
  for (const name of making) {
    const text = readFileSync(new URL(name, folder), 'utf8');
    const at = text.indexOf(step);
    assert.ok(at > 0, name);
    assert.ok(at < text.search(/^ .*(?:tauri build|tauri\.js build) /m), name);
  }
});
