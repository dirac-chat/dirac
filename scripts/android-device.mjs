import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function parseDevices(text) {
  return text.split(/\r?\n/).flatMap(line => {
    const match = line.match(/^(.+?)\s+(device|offline|unauthorized|recovery|sideload|bootloader|no permissions)(?:\s|$)(.*)$/);
    if (!match) return [];
    return [{ serial: match[1].trim(), state: match[2],
      transport: match[3].match(/\btransport_id:(\d+)/)?.[1] }];
  });
}

export function createAdb(adb, env) {
  return args => {
    const result = spawnSync(adb, args, {
      env, encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) {
      throw new Error(`adb ${args.join(' ')}: ${result.error?.code === 'ETIMEDOUT'
        ? 'timed out after 5 seconds' : result.error?.message || result.stderr.trim() || `exit ${result.status}`}`);
    }
    return result.stdout;
  };
}

// Inject commands and time so recovery can be tested without touching a phone.
export async function discoverDevice({ run, serial, waitSeconds = 30,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now,
  notice = () => {}, windows = process.platform === 'win32', env = process.env }) {
  const deadline = now() + waitSeconds * 1000;
  let devices = [], lastError = '', restarted = false, waiting = false;
  let triedLegacy = env.ADB_USB_LEGACY === '1';
  while (true) {
    try { devices = parseDevices(run(['devices', '-l'])); }
    catch (error) { devices = []; lastError = error.message; }
    const online = devices.filter(d => d.state === 'device');
    const candidates = online.filter(d => !serial || d.serial === serial);
    if (!serial && candidates.length > 1) {
      throw new Error(`Several Android devices are connected. Choose one with -Device SERIAL: ${candidates.map(d => d.serial).join(', ')}`);
    }
    const selected = candidates[0];
    if (selected && selected.serial !== '(no serial number)') {
      try {
        const abi = run(['-s', selected.serial, 'shell', 'getprop', 'ro.product.cpu.abi']).trim();
        if (!abi) throw new Error('Phone returned an empty architecture');
        return { serial: selected.serial, abi, serials: online.map(d => d.serial), legacy: env.ADB_USB_LEGACY === '1' };
      } catch (error) { lastError = error.message; }
    } else if (online.some(d => d.serial === '(no serial number)')) {
      lastError = 'ADB reports a broken USB transport as (no serial number)';
    }
    // Never restart a shared server while another authorized device is present,
    // or reset an authorization handshake. A fresh launch will retry if needed.
    const mayRestart = !devices.some(d => d.state === 'unauthorized') &&
      !online.some(d => d !== selected && d.serial !== '(no serial number)');
    if (!restarted && mayRestart) {
      notice('ADB connection unavailable; restarting the debugging server once.');
      restarted = true;
      try { run(['kill-server']); run(['start-server']); }
      catch (error) { lastError = error.message; }
    } else if (windows && restarted && !triedLegacy && mayRestart) {
      // Platform-tools 37.0.1 documents this fallback; keep the same ADB version.
      // https://developer.android.com/tools/releases/platform-tools#3701_july_2026
      triedLegacy = true;
      notice('Retrying with the supported Windows USB compatibility backend (same ADB version).');
      env.ADB_USB_LEGACY = '1';
      try { run(['kill-server']); run(['start-server']); }
      catch (error) { lastError = error.message; }
    }
    if (!waiting) {
      notice(`Waiting up to ${waitSeconds}s for the phone. Keep it unlocked and accept any USB debugging prompt.`);
      waiting = true;
    }
    if (now() >= deadline) break;
    await sleep(Math.min(1000, deadline - now()));
  }
  const listing = devices.length ? devices.map(d => `${d.serial}: ${d.state}`).join(', ') : 'no devices listed';
  const reason = devices.some(d => d.state === 'unauthorized')
    ? 'Unlock the phone and accept Allow USB debugging (Always allow from this computer).'
    : 'Unlock the phone and reconnect its USB cable. If Windows still sees the phone but ADB does not, toggle USB debugging off/on. For a phone previously used in WSL, check usbipd list and detach it from WSL first.';
  throw new Error(`Android connection did not become ready: ${listing}. ${reason}${lastError ? ` Last ADB error: ${lastError}.` : ''}`);
}

export function tauriDeviceName(run, serial) {
  const args = ['-s', serial];
  if (serial.startsWith('emulator-')) {
    return run([...args, 'emu', 'avd', 'name']).split(/\r?\n/)[0].trim();
  }
  try {
    const name = run([...args, 'shell', 'dumpsys', 'bluetooth_manager']).match(/\bname: ([^\r\n]+)/)?.[1].trim();
    if (name) return name;
  } catch { /* A locked-down Bluetooth service can still expose a model. */ }
  return run([...args, 'shell', 'getprop', 'ro.product.model']).trim();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [adb, serial, seconds, mode = 'dev'] = process.argv.slice(2);
  const env = { ...process.env };
  const run = createAdb(adb, env);
  // JSON lines avoid Windows PowerShell 5.1 treating native stderr as a fatal
  // PowerShell exception. Notices are streamed while discovery is still running.
  const emit = value => process.stdout.write(`${JSON.stringify(value)}\n`);
  try {
    const result = await discoverDevice({ run, env, serial: serial === '*' ? undefined : serial,
      waitSeconds: Number(seconds || 30), notice: message => emit({ notice: message }) });
    let tauriName = null;
    if (mode === 'dev' && result.serials.length > 1) {
      const names = result.serials.map(id => tauriDeviceName(run, id));
      tauriName = names[result.serials.indexOf(result.serial)];
      if (!tauriName || names.filter(name => name === tauriName).length !== 1) {
        throw new Error('Tauri cannot distinguish these device names. Disconnect the other device before live development.');
      }
    }
    emit({ ...result, tauriName });
  } catch (error) { emit({ error: error.message }); process.exitCode = 1; }
}
