import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { eventually } from './webdriver.mjs';

// What the desktop store key suite does differently on each system: where
// the app keeps its data, how it is started and seen to have ended, and how
// the system's secret store is asked about the app's key.

const PATIENCE = { timeout: 60_000 };

const linux = (identifier) => {
  const { XDG_DATA_HOME: data, XDG_CACHE_HOME: cache } = process.env;
  return {
    ready: !!data && !!cache,
    needs: 'XDG_DATA_HOME and XDG_CACHE_HOME (fresh folders)',
    appData: data && join(data, identifier),
    /** The folders the webview writes to, the app's own included. */
    webviewData: cache ? [join(cache, identifier)] : [],
    // What WebKit keeps between starts is in the app's own folder.
    snapshots: [],
    /** When the app is killed while it encrypts, in ms after its start. */
    kills: [150, 300, 450, 600, 750, 900, 1050, 1200, 1500, 2000],
    store: /Secret Service/,
    lostStore: /GNOME Keyring/,
    running: async (binary) => {
      try {
        execFileSync('pgrep', ['-f', binary]);
        return true;
      } catch {
        return false;
      }
    },
    start: (wd, binary) =>
      wd.session({ browserName: 'wry', 'tauri:options': { application: binary } }),
    keyKept: () => {
      try {
        const key = execFileSync(
          'secret-tool',
          ['lookup', 'service', identifier, 'username', 'store-key'],
          { encoding: 'utf8' }
        );
        return key.length === 64;
      } catch {
        return false;
      }
    },
    deleteKey: () => {
      execFileSync('secret-tool', ['clear', 'service', identifier, 'username', 'store-key']);
    },
  };
};

/**
 * Windows. An elevated WebView2 ignores the flag EdgeDriver sets in the
 * environment, so the app is started here and EdgeDriver joins its debugging
 * port, `WEBVIEW2_PORT`, which a policy sets for the app (`desktop-smoke.yml`).
 *
 * The app from its Store package (`scripts/msix.mjs`) is named by its app ID,
 * `DIRAC_APP_ID`, with `DIRAC_APP` its program in the installed package. Its
 * data is in the package's own AppData.
 */
const windows = (identifier) => {
  const { APPDATA, LOCALAPPDATA, WEBVIEW2_PORT: port, DIRAC_APP_ID: packaged } = process.env;
  const own =
    packaged &&
    LOCALAPPDATA &&
    join(LOCALAPPDATA, 'Packages', packaged.split('!')[0], 'LocalCache');
  const roaming = own ? join(own, 'Roaming') : APPDATA;
  const local = own ? join(own, 'Local') : LOCALAPPDATA;
  // Not through WMI: this is asked several times a second, and the runner
  // itself needs WMI to end a step.
  const processes = async () => {
    const { stdout } = await promisify(execFile)(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-Process | ForEach-Object { "$($_.Id) $($_.Path)" }',
      ],
      { encoding: 'utf8', timeout: 30_000 }
    );
    return stdout.split(/\r?\n/).map((line) => {
      const [, id, path] = /^(\d+) ?(.*)$/.exec(line.trim()) ?? [];
      return { id, path: path?.toLowerCase() ?? '' };
    });
  };
  const webviews = (all) => all.filter(({ path }) => path.endsWith('\\msedgewebview2.exe'));
  /** The webviews of other programs: those there before the app's first start. */
  let others;
  const credential = () =>
    execFileSync('cmdkey', ['/list'], { encoding: 'utf8', timeout: 60_000 })
      .split(/\r?\n/)
      .map((line) => /target=(.*store-key.*)$/.exec(line.trim())?.[1])
      .find((target) => target?.includes(identifier));
  let child;
  const stop = () => {
    if (child && packaged) {
      spawnSync('taskkill', ['/F', '/IM', 'Dirac.exe'], { stdio: 'ignore', timeout: 30_000 });
    }
    child?.kill();
    child = undefined;
  };
  return {
    ready: !!roaming && !!local && !!port,
    needs: 'WEBVIEW2_PORT',
    appData: roaming && join(roaming, identifier),
    webviewData: local ? [join(local, identifier)] : [],
    snapshots: local ? [join(local, identifier)] : [],
    kills: [300, 600, 900, 1200, 1500, 1800, 2200, 2600, 3200, 4000],
    store: /Windows Credential Manager/,
    lostStore: /Windows Credential Manager/,
    // WebView2's processes outlive the app by a moment and hold its files.
    running: async (binary) => {
      const all = await processes();
      return (
        all.some(({ path }) => path === binary.toLowerCase()) ||
        webviews(all).some(({ id }) => !others?.has(id))
      );
    },
    start: async (wd, binary) => {
      others ??= new Set(webviews(await processes()).map(({ id }) => id));
      // An app of a package runs as one only if the shell starts it.
      child = packaged
        ? spawn('explorer.exe', [`shell:AppsFolder\\${packaged}`], { stdio: 'ignore' })
        : spawn(binary, [], { cwd: dirname(binary), stdio: 'ignore' });
      await eventually(
        async () => {
          const reply = await fetch(`http://127.0.0.1:${port}/json/version`, {
            signal: AbortSignal.timeout(2_000),
          });
          return reply.ok && !!(await reply.json()).webSocketDebuggerUrl;
        },
        { ...PATIENCE, what: "the app's WebView2" }
      );
      const session = await wd.session({
        browserName: 'webview2',
        'ms:edgeOptions': { debuggerAddress: `127.0.0.1:${port}` },
      });
      // WebView2 opens on about:blank before the window gets its page.
      await eventually(
        async () =>
          /^https?:\/\/tauri\.localhost$/.test(await session.execute('return location.origin')),
        { ...PATIENCE, what: "the app's page" }
      );
      const { end } = session;
      return {
        ...session,
        // EdgeDriver does not own a process it joined.
        end: async () => {
          await end().catch(() => undefined);
          stop();
        },
      };
    },
    // An app whose session never began still runs, and Node waits for it.
    stop,
    keyKept: () => !!credential(),
    deleteKey: () => {
      execFileSync('cmdkey', [`/delete:${credential()}`], { timeout: 60_000 });
    },
  };
};

export const desktopPlatform = (identifier) =>
  process.platform === 'win32' ? windows(identifier) : linux(identifier);

/** Installs the NSIS package `setup` over the app `binary`, as its updater does. */
export const installOver = async (setup, binary) => {
  if (!existsSync(setup)) throw new Error('the update to install is missing');
  // NSIS takes the folder last and unquoted, so it must hold no space.
  await promisify(execFile)(setup, ['/S', '/UPDATE', `/D=${dirname(binary)}`], {
    timeout: 180_000,
  });
};
