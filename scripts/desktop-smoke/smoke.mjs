import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { elementId, eventually, webdriver } from '../../web/tests/support/webdriver.mjs';
import { createMacDiscovery, macDiscovery } from './mac-discovery.mjs';
import { findControl, resetFixtureSession } from './controls.mjs';

const platform = { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform];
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
  // Through the page's own elements, which the Mac driver does not reach.
  ...(mac ? [] : ['4 read an open direct chat at once']),
  ...(platform === 'linux' ? [] : ['5 notifications of a message and a call, and their clicks']),
];
const selected = process.argv[2];
assert.ok(selected === undefined || /^[12345]$/.test(selected), 'choose a tier number from 1 through 5');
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
  // A button that stays pressed is not one of macOS's buttons.
  settings: ['[data-testid="account-tab"]', nativeButton('Settings'), nativeText('Settings')],
  logout: ['', nativeButton('Log out'), nativeText('Log out')],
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
const clickText = async (text, scope = 'button') => {
  const target = await eventually(async () => mac
    ? (await session.find(nativeButton(text), 'xpath'))[0]
    : elementId(await session.execute(`return [...document.querySelectorAll(arguments[0])]
        .find((el) => el.innerText.trim() === arguments[1]) ?? null`, scope, text)),
  { what: 'button with expected label' });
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
    const child = spawn(app, [], { cwd: dirname(app), stdio: 'ignore' });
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
    'appium:appPath': app, 'appium:skipAppKill': false, 'appium:newCommandTimeout': 0,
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
    await eventually(async () => /^tauri:\/\/localhost$|^https?:\/\/tauri\.localhost$/.test(
      await session.execute('return location.origin')), { what: 'Dirac main webview origin' });
  }
  checkpoint = task;
}

async function quit() {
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
    if (await textPresent('Couldn’t find the homeserver.') ||
        await textPresent('Couldn’t connect to the homeserver. Check the address or try again later.')) {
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

async function openRoom(details) {
  checkpoint = 'wait for the fixture room in the sidebar';
  const room = await eventually(async () => mac
    ? (await session.find(nativeText(details.roomName), 'xpath'))[0]
    : (await session.find(`[data-room-id=${JSON.stringify(details.room)}]`))[0],
  { what: 'fixture room in the sidebar' });
  await session.click(room);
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
  control: 'find Log out in Settings',
  dialog: 'observe the logout confirmation',
  done: 'confirm logout and see the signed-out screen',
};

async function logout() {
  checkpoint = logoutSteps.settings;
  await click(locators.settings);
  if (mac) {
    checkpoint = logoutSteps.control;
    // macOS exposes the entry's caption as an accessibility title.
    await click(locators.logout);
    checkpoint = logoutSteps.dialog;
    await first(['', nativeTextContaining('Log out of this account?')]);
  } else {
    checkpoint = 'open the logout confirmation';
    await clickText('Log out', '[data-settings-menu] button');
    await waitText('Log out of this account?');
  }
  checkpoint = logoutSteps.done;
  if (mac) {
    const buttons = await session.find(nativeButton('Log Out'), 'xpath');
    await session.click(buttons.at(-1));
  } else await clickText('Log Out', '[data-testid="logout-dialog"] button');
  await signedOut();
}

async function captureLogoutEvidence(tier) {
  if (!mac || !session || !Object.values(logoutSteps).includes(checkpoint)) return;
  const labels = ['Settings', 'Devices & Encryption', 'Log out', 'Log Out', 'Cancel', 'Homeserver'];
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
  const url = `${fixture.url}/lease/${platform}${path}`;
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

// The system's own screen, outside the app.
const run = (program, args) => execFileSync(program, args, { encoding: 'utf8', timeout: 120_000 }).trim();
const screen = (...args) => mac
  ? run('osascript', ['scripts/desktop-smoke/notifications.applescript', ...args])
  : run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    'scripts/desktop-smoke/notifications.ps1', ...args]);
// macOS asks once whether Dirac may notify, after the first sign-in.
let mayNotify = !mac;
const allowNotifications = () => {
  if (mayNotify) return 'answered before';
  const answer = screen('allow');
  mayNotify = answer.startsWith('allowed');
  return answer;
};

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
    await eventually(async () => await textPresent('Couldn’t find the homeserver.') ||
      await textPresent('Couldn’t connect to the homeserver. Check the address or try again later.'),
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
  results.notificationsAllowed = allowNotifications();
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

// Through the system's own screen: its pop-ups and its notification center.
// Before the call: macOS' question for the microphone stays on the screen.
if (platform !== 'linux') await runTier(tiers.at(-1), async () => {
  checkpoint = 'read the run-local fixture';
  fixture ??= readFixture();
  const details = { ...await progress(), url: fixture.url };
  await prepareMacDiscovery();
  const shot = (name) => {
    if (!diagnostics) return;
    const file = join(diagnostics, `notification-${name}.png`);
    if (mac) run('screencapture', ['-x', file]);
    else screen('shot', file);
  };
  const sender = 'Frank Peer';
  const seen = [];
  results.notifications = { seen };
  const inFront = async () => mac ? screen('front') === 'Dirac' : session.execute('return document.hasFocus()');
  const away = async () => {
    if (mac) screen('away');
    else {
      await session.execute("location.hash = '#/home/'");
      screen('minimize', String(installedProcess.pid));
    }
    await eventually(async () => !(await inFront()), { what: 'the window to be away' });
  };
  // The chat was not opened before: its message on screen is the click's.
  const opened = ({ event, text }) => eventually(async () => await inFront() && (mac
    ? textPresent(text)
    : session.execute(`const at = decodeURIComponent(location.hash);
        return at.includes(arguments[0]) && at.includes(arguments[1])`, details.unopened, event)),
  { timeout: 20_000, what: 'the room of the clicked notification' });
  const notify = async (how, clickIt) => {
    await away();
    const message = await progress('/message', 'POST');
    await delay(mac ? 1_500 : 6_000);
    shot(`${how}-message`);
    // It says what the message says.
    if (!mac) assert.match(screen('find', message.text), /^found/);
    seen.push(`${how}: ${clickIt()}`);
    shot(`${how}-click`);
    await opened(message);
    shot(`${how}-opened`);
  };

  // One that fails does not keep the others from showing what they do.
  const failed = [];
  const stage = async (what, go) => {
    checkpoint = what;
    try {
      await go();
      seen.push(`ok: ${what}`);
    } catch (error) {
      failed.push(what);
      seen.push(`failed: ${what} (${driverFinding(error) ?? 'see the pictures'})`);
      if (process.env.SMOKE_DEBUG === '1') console.error(error);
      shot(`failed-${failed.length}`);
      // Reading all that is shown takes longer than a banner stays.
      if (mac) seen.push(screen('tree'));
    }
  };

  checkpoint = 'sign in';
  await start();
  await resetFixtureSession(details.roomName, textPresent, logout);
  await login(details);
  if (mac) {
    await first(['', nativeText(details.roomName)]);
    await stage('answer whether Dirac may notify', async () => {
      shot('question');
      seen.push(allowNotifications());
      assert.ok(mayNotify);
      shot('answered');
    });
  } else {
    await first([`[data-room-id=${JSON.stringify(details.unopened)}]`]);
    for (let round = 0; round < 10; round += 1) {
      await session.execute(`document.querySelector('[data-testid="verify-later"]')?.click();
        [...document.querySelectorAll('button')].find((el) => el.innerText.trim() === 'Keep off')?.click();`);
      await delay(500);
    }
    // The runner starts with Do not disturb on: the first is in the center only.
    await stage('click a message in the notification center', () => notify('center', () => {
      assert.match(screen('find', sender), /^found/);
      screen('center');
      shot('center-open');
      return screen('click', 'center');
    }));
    await stage('turn Do not disturb off', async () => {
      await away();
      await progress('/message', 'POST');
      await delay(6_000);
      screen('center');
      screen('click', 'undisturb');
      shot('undisturbed');
      screen('center');
      screen('patient');
    });
  }
  await stage('click the pop-up of a message', () =>
    notify('popup', () => screen('click', mac ? sender : 'popup')));

  const calls = `return !!document.querySelector('[data-testid="incoming-calls"]')`;
  // The question about an unverified device comes once that has held for a
  // while, and macOS tells of nothing under a dialog.
  const ringing = async () => {
    if (!mac) return session.execute(calls);
    const [later] = await session.find(nativeButton('Continue for now'), 'xpath');
    if (later) await session.click(later);
    return textPresent('Decline');
  };
  await stage('click the pop-up of a call', async () => {
    await away();
    await progress('/ring', 'POST');
    await delay(mac ? 1_500 : 3_000);
    shot('call');
    if (!mac) assert.match(screen('find', 'Incoming call'), /^found/);
    seen.push(`call: ${screen('click', mac ? 'Incoming call' : 'popup')}`);
    await eventually(async () => await inFront() && ringing(),
      { timeout: 20_000, what: 'the window with the call' });
    shot('call-opened');
  });
  await progress('/hangup', 'POST');
  await stage('the notification of a call that ended goes', async () => {
    await eventually(async () => !(await ringing()), { what: 'the call to go' });
    await away();
    await progress('/ring', 'POST');
    await delay(mac ? 1_500 : 3_000);
    shot('second-call');
    assert.match(screen('find', 'Incoming call'), /^found/);
    await progress('/hangup', 'POST');
    await delay(mac ? 1_500 : 5_000);
    shot('second-call-ended');
    assert.equal(screen('find', 'Incoming call'), 'nothing');
  });
  checkpoint = failed.join('; ');
  assert.equal(failed.length, 0);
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
      await session.click(await hoverButton('Share Screen'));
      await hoverButton('Share Screen');
    } else {
      checkpoint = 'macOS Share is hidden on unsupported WebKit';
      assert.equal(await textPresent('Share Screen'), false);
    }
    assert.equal(await textPresent('Stop Sharing Screen'), false);
    assert.ok((await progress()).inCall);
  }
  checkpoint = 'end the call and remove its MatrixRTC membership';
  await clickText('End');
  await eventually(async () => !(await progress()).inCall, { what: 'peer sees call teardown' });
});

if (!mac) await runTier(tiers[3], async () => {
  checkpoint = 'read the run-local direct chat fixture';
  fixture ??= readFixture();
  const details = { ...await progress(), url: fixture.url };
  checkpoint = 'sign in and open the direct chat';
  await start();
  await resetFixtureSession(details.roomName, textPresent, logout);
  await login(details);
  const row = `[data-room-id=${JSON.stringify(details.direct)}]`;
  await first(['[data-testid="home-tab"]']);
  const open = () => session.execute('location.hash = arguments[0]',
    `#/direct/${encodeURIComponent(details.direct)}/`);
  await open();
  await first(['[data-testid="timeline"] [data-item-id]']);
  // What a sign-in and an encrypted room ask. The app asks about an unverified
  // device only once that has held for a while, and a chat under a dialog is
  // not read.
  checkpoint = 'answer what the app asks after a sign-in';
  const asked = await eventually(() => session.execute(`
    [...document.querySelectorAll('button')].find((el) => el.innerText.trim() === 'Keep off')?.click();
    const later = document.querySelector('[data-testid="verify-later"]');
    later?.click();
    return !!later;`), { timeout: 40_000, every: 500, what: 'the question about the new device' })
    .catch(() => false);
  await eventually(() => session.execute(`
    [...document.querySelectorAll('button')].find((el) => el.innerText.trim() === 'Keep off')?.click();
    return !document.querySelector('#portalContainer')?.innerText.trim();`),
  { timeout: 10_000, every: 500, what: 'the questions to close' });
  if (installedProcess) {
    checkpoint = 'bring the window to the front';
    execFileSync('powershell', ['-NoProfile', '-Command',
      `(New-Object -ComObject WScript.Shell).AppActivate(${installedProcess.pid})`], { timeout: 30_000 });
  }
  await click(locators.composer);
  const window = await session.execute(
    'return { focus: document.hasFocus(), shown: document.visibilityState }');
  results.directChat = { window, askedToVerify: asked, reads: [] };
  for (let round = 0; round < Number(process.env.SMOKE_READS || 6); round += 1) {
    checkpoint = 'the peer sees its message read';
    const reply = await fetch(`${fixture.url}/lease/${platform}/direct`, {
      method: 'POST', headers: { authorization: `Bearer ${fixture.lease}` },
      signal: AbortSignal.timeout(30_000),
    }).catch(() => undefined);
    if (!reply?.ok) throw blocked('fixture tunnel or peer unavailable');
    const { read, took, late, requests } = await reply.json();
    results.directChat.reads.push(read ? took : 'never');
    if (!read) {
      results.directChat.missed = {
        readAfterAll: late,
        requests,
        ...await session.execute(`const timeline = document.querySelector('[data-testid="timeline"]');
          const scroll = [timeline, ...timeline.querySelectorAll('*')]
            .find((el) => el.scrollHeight > el.clientHeight + 200);
          return { focus: document.hasFocus(), shown: document.visibilityState,
            rows: timeline.querySelectorAll('[data-item-id]').length,
            below: scroll && Math.round(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight),
            height: scroll?.clientHeight, window: window.innerHeight,
            jump: document.body.innerText.includes('Jump to Latest'),
            offline: !navigator.onLine, dialog: document.querySelector('#portalContainer')?.innerText.slice(0, 300),
            badge: !!document.querySelector(arguments[0]) };`,
          `${row} [data-testid="unread-badge"]`),
      };
    }
    assert.ok(read && took < 4_000, 'the open direct chat was not read at once');
    checkpoint = 'nothing of the open direct chat stays unread';
    await eventually(() => session.execute(
      'return !!document.querySelector(arguments[0]) && !document.querySelector(arguments[1])',
      row, `${row} [data-testid="unread-badge"]`), { timeout: 5_000, what: 'the badge to go' });
  }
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
