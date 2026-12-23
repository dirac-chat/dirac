#!/usr/bin/env node
// Puts the programs that make the AppImage into the folder where Tauri's bundler looks for
// them, each at a fixed version and checked by its SHA-256. The bundler takes what is there
// and downloads only what is missing.
//
//   node scripts/prepare-appimage-tools.mjs
//
// The names and the linuxdeploy build belong to one version of the Tauri CLI
// (tauri-bundler, src/bundle/linux/appimage/linuxdeploy.rs, prepare_tools). After an update
// of the CLI, compare them and set TAURI_CLI. linuxdeploy-plugin-gtk.sh is part of the CLI.
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const TAURI_CLI = '2.12.6';

const github = 'https://github.com';
// The head of every AppImage, which starts it. appimagetool takes the file that
// LDAI_RUNTIME_FILE names.
export const RUNTIME = 'runtime-x86_64';
export const TOOLS = [
  {
    name: 'AppRun-x86_64',
    url: `${github}/tauri-apps/binary-releases/releases/download/apprun-old/AppRun-x86_64`,
    sha256: 'f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f',
  },
  {
    name: 'linuxdeploy-07333c6-x86_64.AppImage',
    url: `${github}/tauri-apps/binary-releases/releases/download/linuxdeploy-07333c6/linuxdeploy-x86_64.AppImage`,
    sha256: '36a2d7e274d12e1050d0e9ecfe11d339ed54720b2bec464c286d53f8b07f5c62',
  },
  {
    name: 'linuxdeploy-plugin-appimage.AppImage',
    url: `${github}/linuxdeploy/linuxdeploy-plugin-appimage/releases/download/1-alpha-20250213-1/linuxdeploy-plugin-appimage-x86_64.AppImage`,
    sha256: '992d502a248e14ab185448ddf6f6e7d25558cb84d4623c354c3af350c25fccb3',
  },
  {
    name: RUNTIME,
    url: `${github}/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64`,
    sha256: '2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d',
  },
];

/** Tauri's tool folder (the `dirs` crate's cache folder and `tauri`). */
export const toolsFolder = (env = process.env) =>
  join(env.XDG_CACHE_HOME?.startsWith('/') ? env.XDG_CACHE_HOME : join(homedir(), '.cache'), 'tauri');

async function get(url, pause) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (attempt === 5) throw new Error(`could not download ${url}: ${error.message}`);
      await delay(pause * attempt);
    }
  }
}

/** Downloads and checks every tool, then writes them all; returns the runtime's path. */
export async function prepareTools(folder, tools = TOOLS, pause = 5000) {
  const files = await Promise.all(tools.map(async ({ name, url, sha256 }) => {
    const data = await get(url, pause);
    const found = createHash('sha256').update(data).digest('hex');
    if (found !== sha256) throw new Error(`${url} has the SHA-256 ${found}, expected ${sha256}`);
    return { name, data };
  }));
  mkdirSync(folder, { recursive: true });
  for (const { name, data } of files) writeFileSync(join(folder, name), data, { mode: 0o755 });
  return join(folder, RUNTIME);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.platform !== 'linux' || process.arch !== 'x64') {
      throw new Error('the AppImage is made on 64-bit Linux only');
    }
    const runtime = await prepareTools(toolsFolder());
    if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `LDAI_RUNTIME_FILE=${runtime}\n`);
    console.log(`${TOOLS.length} tools for the AppImage are in place. LDAI_RUNTIME_FILE=${runtime}`);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
