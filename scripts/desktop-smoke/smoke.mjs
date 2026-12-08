import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { elementId, eventually, webdriver } from '../../web/tests/support/webdriver.mjs';
import { createMacDiscovery, macDiscovery } from './mac-discovery.mjs';
import { mediaDimensions } from './media-probe.mjs';
import { findControl, resetFixtureSession } from './controls.mjs';

const platform = { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform];
const fixtureLane = process.env.SMOKE_PLATFORM ?? platform;
const mac = platform === 'macos';
const windowsDebug = platform === 'windows' ? process.env.SMOKE_WEBVIEW2_PORT : undefined;
const port = process.env.SMOKE_DRIVER_URL ?? 'http://127.0.0.1:4444';
const app = process.env.SMOKE_APP;
const output = process.env.SMOKE_RESULTS ?? 'desktop-smoke.json';
const share = process.env.SMOKE_SHARE ?? 'baseline';
const fixtureFile = process.env.SMOKE_LEASE;
const diagnostics = process.env.SMOKE_DIAGNOSTICS;
const tiers = [
  '1 offline launch and discovery',
  '2 password, peer, session restore and logout',
  '3 open call and publish MatrixRTC membership',
  '4 decoded media and sync',
];
const selected = process.argv[2];
assert.ok(selected === undefined || /^[1234]$/.test(selected), 'choose a tier number from 1 through 4');
const chosen = (name) => !selected || name.startsWith(selected);
const results = {
  platform,
  tiers: Object.fromEntries(tiers.filter(chosen).map((name) =>
    [name, { result: 'failed', checkpoint: 'tier did not start' }])),
};
const blocked = (reason) => Object.assign(new Error(reason), { blockedByFixture: true });
let session;
let installedProcess;
let fixture;
let checkpoint;
let livekit;
let discovery;
let livekitFailed = false;
let mediaSocket;

// The native Mac2/XCTest driver only sees accessibility elements. Everything
// after the UI adapter is the same scenario and uses the same Matrix peer.
const names = (text) => {
  const quoted = JSON.stringify(text);
  return `@label=${quoted} or @name=${quoted} or @title=${quoted} or @value=${quoted}`;
};
const nativeText = (text) => `//XCUIElementTypeWebView//*[${names(text)}]`;
const nativeTextContaining = (text) => {
  const quoted = JSON.stringify(text);
  return `//XCUIElementTypeWebView//*[contains(@label,${quoted}) or contains(@name,${quoted}) or contains(@title,${quoted}) or contains(@value,${quoted})]`;
};
const nativeButton = (text) => `//XCUIElementTypeWebView//XCUIElementTypeButton[${names(text)} or .//*[${names(text)}]]`;
const locators = {
  server: ['input:not([name])', '(//XCUIElementTypeWebView//XCUIElementTypeTextField)[1]'],
  username: ['input[name="usernameInput"]', '(//XCUIElementTypeWebView//XCUIElementTypeTextField)[2]'],
  password: ['input[name="passwordInput"]', '//XCUIElementTypeWebView//XCUIElementTypeSecureTextField'],
  composer: [
    '[data-editable-name="RoomInput"]',
    '//XCUIElementTypeWebView//XCUIElementTypeTextView',
    nativeText('Send a message...'),
  ],
  login: ['button[type="submit"]'],
  settings: ['[data-testid="account-tab"]', nativeButton('Settings')],
  logout: ['', nativeButton('Logout'), nativeText('Logout')],
  send: ['button[aria-label="Send"]', nativeButton('Send')],
  call: ['[data-testid="room-call"]:enabled', `${nativeButton('Start Call')}[@enabled="true"]`],
};

const first = (locator) => eventually(async () => (await findControl(session, mac, locator))[0],
  { what: 'requested control' });
const click = async (locator) => session.click(await first(locator));
const type = async (locator, value) => session.type(await first(locator), value);
const textPresent = async (text) => mac
  ? (await session.find(nativeText(text), 'xpath')).length > 0
  : session.execute('return document.body.innerText.includes(arguments[0])', text);
const waitText = (text) => eventually(() => textPresent(text), { what: 'expected text' });
const clickText = async (text, scope = 'button', timeout) => {
  const target = await eventually(async () => mac
    ? (await session.find(nativeButton(text), 'xpath'))[0]
    : elementId(await session.execute(`return [...document.querySelectorAll(arguments[0])]
        .find((el) => el.innerText.trim() === arguments[1]) ?? null`, scope, text)),
  { timeout, what: 'button with expected label' });
  await session.click(target);
};

async function start() {
  const task = checkpoint;
  checkpoint = 'find the installed desktop bundle';
  assert.ok(app && existsSync(app), 'installed executable or bundle is missing');
  checkpoint = 'wait for the desktop automation driver';
  await eventually(async () => {
    const reply = await fetch(`${port}/status`, { signal: AbortSignal.timeout(3_000) });
    return reply.ok && (await reply.json()).value?.ready !== false;
  }, { timeout: 20_000, what: 'driver readiness' });
  if (windowsDebug) {
    checkpoint = 'launch the installed Windows app and detect its WebView2 endpoint';
    const captureLogs = chosen(tiers[3]);
    const child = spawn(app, [], {
      cwd: dirname(app), stdio: captureLogs ? ['ignore', 'pipe', 'pipe'] : 'ignore',
      env: captureLogs ? { ...process.env, RUST_LOG: 'warn,dirac_host_tauri=debug' } : process.env,
    });
    if (captureLogs) {
      results.nativeMediaLog ??= {};
      const count = (chunk) => {
        for (const match of chunk.toString().matchAll(/refused media[^\n]*?status[=: ]+(\d+)|media goes to the app's page at[^\n]*?origins=\[\]/g)) {
          const key = match[1] ? `refused-${match[1]}` : 'empty-allowlist';
          results.nativeMediaLog[key] = (results.nativeMediaLog[key] ?? 0) + 1;
        }
      };
      child.stderr.on('data', count);
      child.stdout.on('data', count);
    }
    installedProcess = child;
    child.on('error', () => { results.startupEvidence = 'Windows could not start the installed process'; });
    await eventually(async () => {
      const version = await fetch(`http://127.0.0.1:${windowsDebug}/json/version`, { signal: AbortSignal.timeout(2_000) });
      return version.ok && Boolean((await version.json()).webSocketDebuggerUrl);
    }, { timeout: 20_000, what: 'WebView2 debugger endpoint' }).catch((error) => {
      results.startupEvidence ??= child.exitCode === null
        ? 'installed process stayed alive without a WebView2 debugger endpoint'
        : 'installed process exited before WebView2 exposed its debugger endpoint';
      throw error;
    });
  }
  checkpoint = 'start the installed app through the desktop driver';
  session = await webdriver(port).session(mac ? {
    platformName: 'Mac', 'appium:automationName': 'Mac2', 'appium:bundleId': 'chat.dirac',
    'appium:appPath': app, 'appium:skipAppKill': false,
  } : windowsDebug ? {
    browserName: 'webview2', 'ms:edgeOptions': { debuggerAddress: `127.0.0.1:${windowsDebug}` },
  } : { browserName: 'wry', 'tauri:options': { application: app } });
  checkpoint = 'observe the main window after startup';
  if (mac) {
    await eventually(async () => (await session.find('//XCUIElementTypeWindow', 'xpath')).length > 0,
      { what: 'Dirac main window' });
  } else {
    // WebView2 opens on about:blank before the shell finishes installing its
    // capture guards and sends the window to the app.
    await eventually(async () => /^(?:tauri:\/\/localhost|https?:\/\/tauri\.localhost)(?:[\/#?]|$)/.test(
      await session.url()), { what: 'Dirac main webview address' });
  }
  checkpoint = task;
}

async function quit() {
  mediaSocket?.close();
  mediaSocket = undefined;
  const current = session;
  session = undefined;
  const child = installedProcess;
  installedProcess = undefined;
  try {
    await current?.end();
  } finally {
    // EdgeDriver doesn't own an attached process. Stop it and wait for exit
    // before relaunching with the same on-disk account.
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await eventually(() => child.exitCode !== null || child.signalCode !== null,
        { timeout: 10_000, what: 'installed Windows process exit' });
    }
  }
}

async function signedOut() {
  await waitText('Homeserver');
  await first(locators.server);
}

async function login(details) {
  checkpoint = 'locate the logged-out homeserver picker';
  await signedOut();
  if (!mac) {
    checkpoint = 'select the fixture homeserver';
    // Keep the real form and native discovery. Only select its server via
    // the same route as the picker, as the existing desktop suite does.
    await session.execute('location.hash = arguments[0]', `#/login/${encodeURIComponent(details.url)}/`);
  }
  checkpoint = 'wait for password discovery on the fixture homeserver';
  try {
    await first(locators.username);
  } catch (error) {
    if (await textPresent('Failed to find homeserver.') ||
        await textPresent('Failed to connect. Either homeserver is unavailable at this moment or does not exist.')) {
      results.loginEvidence = 'Dirac displayed its homeserver discovery error';
    }
    throw error;
  }
  checkpoint = 'enter the username and password';
  await type(locators.username, details.account.user);
  const password = await first(locators.password);
  await session.type(password, details.account.password);
  checkpoint = 'submit the password form';
  if (mac) {
    await session.execute('macos: keys', { elementId: password, keys: ['XCUIKeyboardKeyReturn'] });
  } else {
    await click(locators.login);
  }
}

function roomInSidebar(details) {
  return eventually(async () => mac
    ? (await session.find(nativeText(details.roomName), 'xpath'))[0]
    : (await session.find(`[data-room-id=${JSON.stringify(details.room)}]`))[0],
  { what: 'fixture room in the sidebar' });
}

async function openRoom(details) {
  checkpoint = 'wait for the fixture room in the sidebar';
  await session.click(await roomInSidebar(details));
  checkpoint = 'find the room composer';
  await first(locators.composer);
}

async function hoverButton(tooltip) {
  const buttons = await session.find('//XCUIElementTypeWebView//XCUIElementTypeButton', 'xpath');
  for (const elementId of buttons) {
    try {
      await session.execute('macos: hover', { elementId });
      await delay(550);
      if (await textPresent(tooltip)) return elementId;
    } catch { /* A candidate may have left the tree. */ }
  }
  throw new Error('expected button tooltip did not appear');
}

const logoutSteps = {
  settings: 'open Settings for the signed-in account',
  control: 'find Logout in Settings',
  dialog: 'observe the logout confirmation',
  done: 'confirm logout and see the signed-out screen',
};

async function logout() {
  checkpoint = logoutSteps.settings;
  await click(locators.settings);
  if (mac) {
    checkpoint = logoutSteps.control;
    // macOS exposes the footer's caption as an accessibility title.
    await click(locators.logout);
    checkpoint = logoutSteps.dialog;
    await first(['', nativeTextContaining('about to log out')]);
  } else {
    checkpoint = 'open the logout confirmation';
    await clickText('Logout');
    await waitText('You’re about to log out. Are you sure?');
  }
  checkpoint = logoutSteps.done;
  if (mac) {
    const buttons = await session.find(nativeButton('Logout'), 'xpath');
    await session.click(buttons.at(-1));
  } else await clickText('Logout', '[data-testid="logout-dialog"] button');
  await signedOut();
}

async function captureLogoutEvidence(tier) {
  if (!mac || !session || !Object.values(logoutSteps).includes(checkpoint)) return;
  const labels = ['Settings', 'Devices', 'Logout', 'Cancel', 'Homeserver'];
  const readings = await Promise.allSettled(labels.map(textPresent));
  results.tiers[tier].controls = Object.fromEntries(
    labels.map((label, index) => [label, readings[index].value ?? null])
  );
  // Keep the logged-out form and any recovery dialog out of the artifact.
  if (diagnostics && results.tiers[tier].controls.Homeserver === false &&
    (await findControl(session, true, locators.password)).length === 0 &&
    !(await textPresent('Recovery Key'))) {
    writeFileSync(join(diagnostics, `macos-tier-${tier[0]}.png`), await session.screenshot());
  }
}

function readFixture() {
  if (!fixtureFile || !existsSync(fixtureFile)) throw blocked('fixture handoff did not arrive');
  const { url, lease } = JSON.parse(readFileSync(fixtureFile, 'utf8'));
  const endpoint = new URL(url);
  assert.ok(endpoint.protocol === 'https:' && endpoint.hostname.endsWith('.trycloudflare.com') ||
    platform === 'linux' && endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1',
  'unexpected fixture address');
  assert.match(lease, /^[0-9a-f]{48}$/);
  return { url: endpoint.origin, lease };
}

async function prepareMacDiscovery() {
  if (!mac || discovery) return;
  checkpoint = 'start loopback fixture discovery';
  results.macDiscovery = { requests: 0 };
  const server = createMacDiscovery(fixture.url, () => { results.macDiscovery.requests += 1; });
  // Only serve delegation. The app talks directly to Synapse over HTTPS.
  server.listen(macDiscovery);
  try {
    await once(server, 'listening');
  } catch {
    throw blocked('could not start loopback discovery');
  }
  discovery = server.unref();
}

async function progress(path = '', method = 'GET') {
  const url = `${fixture.url}/lease/${fixtureLane}${path}`;
  const reply = await fetch(url, {
    method, headers: { authorization: `Bearer ${fixture.lease}` },
    signal: AbortSignal.timeout(8_000),
  }).catch(() => undefined);
  if (!reply?.ok) throw blocked('fixture tunnel or peer unavailable');
  return reply.json().catch(() => { throw blocked('fixture returned no Matrix test state'); });
}

async function startSfu(details) {
  const binary = process.env.SMOKE_LIVEKIT;
  assert.ok(binary && existsSync(binary), 'LiveKit dependency missing');
  const config = join(process.env.RUNNER_TEMP ?? process.env.TMPDIR ?? '.', 'desktop-smoke-livekit.yaml');
  assert.match(details.sfuSecret, /^[0-9a-f]{48}$/);
  const sfuPort = details.sfuPort;
  assert.ok(Number.isInteger(sfuPort) && sfuPort > 1024 && sfuPort < 65533);
  writeFileSync(config, `port: ${sfuPort}\nbind_addresses: [127.0.0.1]\nrtc:\n  node_ip: 127.0.0.1\n  use_external_ip: false\n  tcp_port: ${sfuPort + 1}\n  udp_port: ${sfuPort + 2}\n  ips:\n    includes: [127.0.0.1/32]\nkeys:\n  desktop-smoke: ${details.sfuSecret}\n`, { mode: 0o600 });
  livekit = spawn(binary, ['--config', config], { stdio: 'ignore' });
  livekit.once('exit', () => { livekitFailed = true; });
  livekit.once('error', () => { livekitFailed = true; });
  await eventually(async () => !livekitFailed &&
    (await fetch(`http://127.0.0.1:${sfuPort}/`, { signal: AbortSignal.timeout(3_000) })).ok,
  { timeout: 15_000, what: 'loopback LiveKit readiness' });
}

function saveResults() {
  writeFileSync(output, `${JSON.stringify(results, null, 2)}\n`);
}

// Driver messages can embed server addresses, file paths and credentials.
// Persist only the fixed diagnostic that matches, never the driver's text.
function driverFinding(error) {
  const message = String(error.message);
  const findings = [
    [/not trusted|accessibility permission|assistive access|not authorized.*automation/i, 'automation permission required'],
    [/DevToolsActivePort/i, 'WebView2 did not publish its DevTools port'],
    [/cannot connect to (microsoft edge|msedge)|chrome not reachable|msedge not reachable/i, 'EdgeDriver could not connect to WebView2'],
    [/unable to discover open pages/i, 'EdgeDriver found no WebView2 page'],
    [/only supports .* version/i, 'driver rejected the installed web engine version'],
    [/session not created/i, 'driver could not create a session'],
    [/element not interactable|not hittable|element click intercepted/i, 'visible control could not be activated'],
    [/invalid selector/i, 'driver rejected a test locator'],
    [/timed out|operation was aborted/i, 'expected condition timed out'],
  ];
  return findings.find(([pattern]) => pattern.test(message))?.[1];
}

async function runTier(name, run) {
  if (!chosen(name)) return;
  checkpoint = 'initialize';
  try {
    await run();
    results.tiers[name] = { result: 'passed' };
  } catch (error) {
    results.tiers[name] = { result: error.blockedByFixture ? 'blocked by fixture' : 'failed', checkpoint };
    if (error.blockedByFixture) results.tiers[name].reason = error.message;
    else {
      const finding = driverFinding(error);
      if (finding) results.tiers[name].reason = finding;
    }
    await captureLogoutEvidence(name).catch(() => undefined);
    if (process.env.SMOKE_DEBUG === '1') console.error(error);
    process.exitCode = 1;
  } finally {
    try { await quit(); } catch {
      results.tiers[name] = { result: 'failed', checkpoint: 'quit the installed app' };
      process.exitCode = 1;
    }
    console.log(`${name}: ${results.tiers[name].result}${results.tiers[name].checkpoint ? ` (${results.tiers[name].checkpoint})` : ''}`);
    saveResults();
  }
}

saveResults();

await runTier(tiers[0], async () => {
  const probe = async () => {
    checkpoint = 'launch the installed app and find logged-out controls';
    await start();
    await signedOut();
    checkpoint = 'native backend discovery error on the closed loopback port';
    await eventually(async () => await textPresent('Failed to find homeserver.') ||
      await textPresent('Failed to connect. Either homeserver is unavailable at this moment or does not exist.'),
    { what: 'Dirac discovery error' });
  };
  await probe();
  checkpoint = 'quit before relaunch';
  await quit();
  await probe();
});

await runTier(tiers[1], async () => {
  checkpoint = 'read the run-local Synapse fixture';
  fixture = readFixture();
  const details = { ...await progress(), url: fixture.url };
  await prepareMacDiscovery();
  checkpoint = 'sign in with a password and open the room';
  await start();
  await login(details);
  await openRoom(details);
  checkpoint = 'send the desktop message and see the Matrix peer reply';
  await click(locators.composer);
  await type(locators.composer, details.outgoing);
  await click(locators.send);
  try { await waitText(details.incoming); } catch (error) {
    await progress(); // Distinguish a missing fixture from an app/UI failure.
    throw error;
  }
  assert.ok((await progress()).replied, 'peer did not read and reply to the desktop message');
  checkpoint = 'quit, relaunch and restore the account';
  await quit();
  await start();
  await openRoom(details);
  await waitText(details.incoming);
  checkpoint = 'sign out and return to the logged-out screen';
  await logout();
});

await runTier(tiers[2], async () => {
  checkpoint = 'read the run-local MatrixRTC fixture';
  fixture ??= readFixture();
  const details = { ...await progress(), url: fixture.url };
  await prepareMacDiscovery();
  checkpoint = 'start the runner-local SFU';
  await startSfu(details);
  checkpoint = 'sign in, open the room and click Start Call';
  await start();
  checkpoint = 'reset any session left by the preceding tier';
  await resetFixtureSession(details.roomName, textPresent, logout);
  await login(details);
  await openRoom(details);
  checkpoint = 'detect WebRTC in the desktop webview';
  if (!mac && !(await session.execute('return typeof window.RTCPeerConnection === "function"'))) {
    throw new Error('the desktop web engine exposes no WebRTC');
  }
  checkpoint = 'wait for the room call entry to become enabled';
  await click(locators.call);
  checkpoint = 'open the embedded call view';
  await first([
    'iframe[title="Call Embed"]',
    '//XCUIElementTypeWebView//*[contains(@label,"Call Embed") or contains(@name,"Call Embed")]',
    nativeButton('End'),
  ]);
  checkpoint = 'observe MatrixRTC membership on Synapse';
  try {
    await eventually(async () => (await progress()).inCall, { what: 'peer sees MatrixRTC membership' });
  } catch (error) {
    const observed = await progress();
    results.callEvidence = { jwtIssued: observed.rtcTokenIssued, membershipObserved: observed.inCall };
    if (livekitFailed) throw blocked('runner-local SFU stopped during the call');
    throw error;
  }
  if (mac && share === 'baseline') {
    checkpoint = 'read the installed macOS WebKit build';
    const version = execFileSync('/usr/libexec/PlistBuddy', [
      '-c', 'Print :CFBundleVersion', '/System/Library/Frameworks/WebKit.framework/Resources/Info.plist',
    ], { encoding: 'utf8' }).trim();
    assert.match(version, /^\d+(?:\.\d+)*$/);
    // The native capture gate first supports WebKit build 21624.
    const sharingAvailable = Number(version.split('.')[0]) >= 21624;
    results.macShare = { webkit: version, expectedControl: sharingAvailable ? 'available' : 'hidden' };
    if (sharingAvailable) {
      checkpoint = 'macOS Share stays inactive without a selected screen';
      await session.click(await hoverButton('Start Screenshare'));
      await hoverButton('Start Screenshare');
    } else {
      checkpoint = 'macOS Share is hidden on unsupported WebKit';
      assert.equal(await textPresent('Start Screenshare'), false);
    }
    assert.equal(await textPresent('Stop Screenshare'), false);
    assert.ok((await progress()).inCall);
  }
  checkpoint = 'end the call and remove its MatrixRTC membership';
  await clickText('End');
  await eventually(async () => !(await progress()).inCall, { what: 'peer sees call teardown' });
});

async function observeWebView2Media(mediaIds) {
  if (!windowsDebug) return;
  const targets = await (await fetch(`http://127.0.0.1:${windowsDebug}/json/list`)).json();
  const address = targets.find((target) => target.type === 'page' &&
    /^https?:\/\/tauri\.localhost(?:[/:]|$)/.test(target.url))?.webSocketDebuggerUrl;
  if (!address) return;
  results.webView2Media ??= {};
  const socket = new WebSocket(address);
  mediaSocket = socket;
  const requests = new Map();
  const count = (key) => { results.webView2Media[key] = (results.webView2Media[key] ?? 0) + 1; };
  socket.addEventListener('message', ({ data }) => {
    const { method, params } = JSON.parse(data);
    if (method === 'Network.requestWillBeSent' &&
        /^https?:\/\/dirac-media\.localhost\//.test(params.request.url)) {
      // Only record the native scheme's operation. Its query can contain keys.
      const path = new URL(params.request.url).pathname.split('/');
      const operation = path[2] ?? 'other';
      if (/^(download|thumbnail|encrypted)$/.test(operation)) {
        const label = Object.hasOwn(mediaIds, path.at(-1)) ? mediaIds[path.at(-1)] : 'other';
        requests.set(params.requestId, { operation: `${label} ${operation}`, status: undefined });
      }
    }
    const request = requests.get(params?.requestId);
    if (!request) return;
    if (method === 'Network.responseReceived') request.status = params.response.status;
    if (method === 'Network.responseReceivedExtraInfo') request.status = params.statusCode;
    if (method === 'Network.loadingFailed') {
      const code = /^net::ERR_[A-Z_]+$/.test(params.errorText) ? params.errorText : 'failed';
      count(`${request.operation} ${code}`);
    }
    if (method === 'Network.loadingFailed' || method === 'Network.loadingFinished') {
      if (request.status) count(`${request.operation} HTTP ${request.status}`);
      requests.delete(params.requestId);
    }
  });
  await once(socket, 'open', { signal: AbortSignal.timeout(5_000) });
  socket.send(JSON.stringify({ id: 1, method: 'Network.enable' }));
}

async function currentMedia() {
  if (!mac) return session.execute(`return (${mediaDimensions.toString()})();`);
  const tree = await session.find(nativeTextContaining('smoke-image-'), 'xpath');
  const sizes = {};
  for (const element of tree) {
    for (const attribute of ['label', 'value', 'name', 'title']) {
      const value = await session.attribute(element, attribute).catch(() => undefined);
      if (typeof value !== 'string') continue;
      for (const [, name, width, height] of value.matchAll(/smoke-([a-zA-Z]+)-(\d+)x(\d+)/g)) {
        sizes[name] = [Number(width), Number(height)];
      }
    }
  }
  return sizes;
}

async function openMediaRoom(details) {
  await openRoom(details);
  checkpoint = 'wait for the selected room title';
  await eventually(async () => mac
    ? (await session.find(nativeTextContaining(`smoke-room-${details.roomName}`), 'xpath')).length
    : session.execute(
      'return document.querySelector(\'[data-testid="room-title"]\')?.textContent.trim() === arguments[0]',
      details.roomName,
    ), { what: 'the selected room title' });
}

async function readMediaCases(names) {
  const values = {};
  await eventually(async () => {
    Object.assign(values, Object.fromEntries(Object.entries(await currentMedia())
      .filter(([name, value]) => names.includes(name) && value?.every((dimension) => dimension > 0))));
    return names.every((name) => values[name]);
  }, { timeout: 15_000, what: 'the requested media decoded' }).catch(() => undefined);
  for (const name of names) results.media[name] = values[name] ?? null;
  if (diagnostics && names.some((name) => !values[name])) {
    try {
      writeFileSync(join(diagnostics, `media-${names[0]}.png`), await session.screenshot());
    } catch { /* The decoded sizes already record the failed check. */ }
  }
}

await runTier(tiers[3], async () => {
  checkpoint = 'read the run-local media fixture';
  fixture ??= readFixture();
  const details = { ...await progress(), url: fixture.url };
  await prepareMacDiscovery();
  results.media = {};
  results.sync = {};
  checkpoint = 'launch the media build';
  await start();
  await observeWebView2Media(details.mediaIds).catch(() => { results.webView2Probe = 'unavailable'; });
  await resetFixtureSession(details.roomName, textPresent, logout);
  const signIn = performance.now();
  await login(details);
  await openMediaRoom(details);
  results.sync.signInToRoomMs = Math.round(performance.now() - signIn);
  checkpoint = 'decode timeline images, avatars, emoji and link preview';
  await readMediaCases(['image', 'memberAvatar', 'roomAvatar', 'messageEmoji', 'preview']);
  checkpoint = 'time a message from another client';
  const heldPoll = await eventually(async () => (await progress()).activePolls
    .find(({ timeout, ms }) => timeout > 0 && ms >= 1_000),
  { timeout: 5_000, what: 'a sync request held open' }).catch(() => undefined);
  results.sync.pollBeforePeerMessage = heldPoll ?? null;
  const peerStart = performance.now();
  const livePulse = await progress('/pulse', 'POST');
  const sent = performance.now();
  if (mac) {
    const marker = `smoke-peer-${livePulse.body.split(' ').at(-1)}`;
    await eventually(async () => (await session.find(nativeTextContaining(marker), 'xpath')).length,
      { what: 'peer message visible in the timeline' });
  } else {
    await eventually(() => session.execute(
      'return document.querySelector(\'[data-testid="timeline"]\')?.innerText.includes(arguments[0])',
      livePulse.body,
    ), { what: 'peer message visible in the timeline' });
  }
  const visible = performance.now();
  results.sync.peerAcknowledgedToVisibleMs = Math.round(visible - sent);
  results.sync.peerSendToVisibleMs = Math.round(visible - peerStart);

  await openMediaRoom({ room: details.vault, roomName: details.vaultName });
  checkpoint = 'decode an image in the encrypted room';
  await clickText('Keep off', 'button', 5_000).catch(() => undefined);
  await readMediaCases(['encryptedImage']);
  await openMediaRoom(details);
  checkpoint = 'decode the custom emoji from the emoji board';
  try {
    const opener = ['button[aria-label="Emoji"]', nativeButton('Open smoke emoji board')];
    await eventually(async () => {
      const [button] = await findControl(session, mac, opener);
      if (!button) return false;
      await session.click(button);
      return true;
    }, { timeout: 15_000, what: 'open the emoji board in the selected room' });
    if (!mac) await type(['input[placeholder^="Search"]'], 'smoke_comet');
    await readMediaCases(['boardEmoji']);
  } catch (error) {
    results.media.boardEmoji = null;
    results.boardControl = driverFinding(error) ?? 'could not open the emoji board';
  }

  checkpoint = 'time cold restart until the new room appears in the list';
  await quit();
  const newRoom = await progress('/restart-room', 'POST');
  const coldStart = performance.now();
  await start();
  results.sync.startToWebViewMs = Math.round(performance.now() - coldStart);
  await roomInSidebar(newRoom);
  results.sync.startToCurrentListMs = Math.round(performance.now() - coldStart);
  const state = await progress();
  results.sync.requestTimeoutsMs = state.syncTimeouts;
  results.sync.completedPolls = state.syncReplies;
  results.sync.failedRequests = state.failures;
  checkpoint = 'every media case decoded';
  assert.ok(Object.values(results.media).every(Boolean));
});

if (mac && share === 'picker' && chosen(tiers[2])) {
  results.macShare = { result: 'failed', reason: 'not built' };
  console.log('macOS picker: failed (not built)');
  process.exitCode = 1;
  saveResults();
}

try {
  fixture ??= readFixture();
  await progress('/done', 'POST');
} catch { /* The fixture expires on its own if it cannot receive completion. */ }
livekit?.kill();
discovery?.close();
