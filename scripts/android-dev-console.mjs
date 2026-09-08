import { spawn, spawnSync } from 'node:child_process';
import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';

function parseRecord(line) {
  const match = stripVTControlCharacters(line).match(/^\d{2}-\d{2}\s+(\d{2}:\d{2}:\d{2})\.\d+\s+\d+\s+\d+\s+([VDIWEFA])\s+(.+?)\s*:\s?(.*)/);
  if (!match) return null;
  return { time: match[1], level: match[2], tag: match[3], message: match[4] };
}

export function createConsolePolicy({ now = Date.now, intervalMs = 5000, limit = 5 } = {}) {
  let windowStart = now();
  let normal = 0;
  let errors = 0;
  let omitted = 0;
  let matrixLines = 0;
  return {
    render(line) {
      const record = parseRecord(line);
      if (!record) return line;
      const { time, level, tag } = record;
      const message = record.message.replace(/^File: .*? - Line \d+ - Msg: /, '');
      // These SDK diagnostics vary by event/room/key, so exact deduplication
      // does not help. Group the whole history/decryption diagnostic family,
      // including Rust tracing's separately emitted source/context lines.
      if (tag === 'Tauri/Console' && !'FA'.includes(level) && (
        /matrix_sdk_crypto::machine: Failed to decrypt a room event|Error decrypting event\b|Decrypted event .* is not in room .* ignoring/.test(message) ||
        /^\s*at .*matrix-sdk-crypto\/src\/machine\//.test(message) ||
        /^\s*in matrix_sdk_crypto::machine::decrypt_room_event\b/.test(message)
      )) {
        matrixLines++;
        return matrixLines === 1 ? '[Android] Matrix decryption/history diagnostics grouped; full details are in the session log.\n' : '';
      }
      if (isFrameworkChatter(line)) return '';
      let summary = '';
      if (now() - windowStart >= intervalMs) {
        if (omitted) summary = `[Android] ${omitted} additional log lines saved to the session log.\n`;
        windowStart = now();
        normal = errors = omitted = 0;
      }
      // Separate error allowance ensures warning/info floods cannot consume it.
      // Fatal records bypass the budget; build-tool output never enters it.
      if (!'FA'.includes(level)) {
        const count = level === 'E' ? errors++ : normal++;
        if (count >= limit) { omitted++; return summary; }
      }
      const compact = message.length > 240 && !'FA'.includes(level) ? `${message.slice(0, 240)}… [full message in log]` : message;
      return `${summary}${time} ${level} ${tag}: ${compact}\n`;
    },
    finish() {
      const summaries = [];
      if (matrixLines) summaries.push(`${matrixLines} Matrix diagnostic lines`);
      if (omitted) summaries.push(`${omitted} additional Android log lines`);
      return summaries.length ? `[Android] Session log contains ${summaries.join(' and ')}.\n` : '';
    },
  };
}

// Tauri asks logcat for *:I, which includes per-frame OEM graphics diagnostics.
// Default to framework warnings/errors plus app logs. Match Android records
// only: Vite, Cargo, Gradle, and ordinary stdout/stderr pass through unchanged.
export function isFrameworkChatter(line) {
  const record = stripVTControlCharacters(line).match(/^\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+\d+\s+([VDIWEFA])\s+(.+?)\s*:\s?(.*)/);
  if (!record) return false;
  const [, level, tag, message] = record;
  if ('WEFA'.includes(level)) return false;
  if (/^(?:RustStdoutStderr|Tauri(?:\/.*)?|ShareTarget|dirac(?::.*)?)$/.test(tag)) return false;
  // WebView console output can also use Chromium's tag, depending on version.
  if (tag === 'chromium' && /\[(?:VERBOSE|DEBUG|INFO|WARNING|ERROR):CONSOLE\(/.test(message)) return false;
  return true;
}

export function createDevLogFilter({ policy, capture = () => {} } = {}) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  return new Transform({
    transform(chunk, encoding, callback) {
      capture(chunk);
      pending += decoder.write(chunk);
      let end;
      while ((end = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, end + 1);
        pending = pending.slice(end + 1);
        this.push(policy ? policy.render(line) : isFrameworkChatter(line) ? '' : line);
      }
      // Bound buffering even for unusual native output without line breaks.
      if (pending.length > 65536) {
        this.push(pending);
        pending = '';
      }
      callback();
    },
    flush(callback) {
      pending += decoder.end();
      if (pending) this.push(policy ? policy.render(pending) : isFrameworkChatter(pending) ? '' : pending);
      callback();
    },
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const logDir = resolve('.android-tools/logs');
  mkdirSync(logDir, { recursive: true });
  const logPath = resolve(logDir, `android-dev-${new Date().toISOString().replaceAll(':', '-')}-${process.pid}.log`);
  const logFile = openSync(logPath, 'wx');
  console.error(`Full Android dev log: ${logPath}`);
  const policy = createConsolePolicy();
  const capture = (chunk) => writeSync(logFile, chunk);
  const child = spawn(process.execPath, process.argv.slice(2), {
    stdio: ['inherit', 'pipe', 'pipe'],
  });
  child.stdout.pipe(createDevLogFilter({ policy, capture })).pipe(process.stdout, { end: false });
  child.stderr.pipe(createDevLogFilter({ policy, capture })).pipe(process.stderr, { end: false });
  let interrupted;
  // A piped Windows child does not reliably receive the console's Ctrl+C.
  // Stop its entire tree so Vite and logcat do not outlive the dev command.
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      if (interrupted) return;
      interrupted = signal;
      if (process.platform === 'win32') {
        const stopped = spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        if (stopped.error || stopped.status !== 0) {
          console.error(`Could not stop dev process tree ${child.pid}; stopping the direct child.`);
          child.kill();
        }
      } else {
        child.kill(signal);
      }
    });
  }
  child.on('error', (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.on('close', (code, signal) => {
    closeSync(logFile);
    process.stderr.write(policy.finish());
    process.exitCode = interrupted ? (interrupted === 'SIGINT' ? 130 : 143) : code ?? (signal === 'SIGINT' ? 130 : 1);
  });
}
