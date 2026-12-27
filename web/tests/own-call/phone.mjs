// The phone of the test of our own calls: an emulator with the test app built
// with `DIRAC_CALLS=own`, driven over adb. What it decodes it writes to the
// system log (`TestSignals.kt`), which this reads as it comes.

import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { _android as android } from 'playwright-core';
import { androidDevices } from '../support/androidDevice.mjs';
import { eventually } from '../support/homeserver.mjs';

/** The test app, which this empties and stops: so on an emulator only. */
export const PACKAGE = 'chat.dirac.dev';
const SCREEN = `${PACKAGE}/chat.dirac.owncalls.OwnCallActivity`;

export class Phone {
  constructor(serial) {
    this.serial = serial;
    // A real phone can have Dirac Dev with somebody's accounts.
    if (this.shell('getprop ro.boot.qemu; getprop ro.kernel.qemu').split(/\s+/)[0] !== '1') {
      throw new Error(`${serial} is no emulator, and this test empties Dirac Dev`);
    }
    /** By `tone:<Hz>` and `picture:<color>`: when it was heard or moved. */
    this.decoded = {};
    /** What it did, as `{ at, what }`. */
    this.steps = [];
    /** The longest gap of each tone within a report, as `{ at, tone, gap }`. */
    this.gaps = [];
    this.adb('logcat', '-G', '16M');
    this.log = spawn(
      'adb',
      ['-s', serial, 'logcat', '-T', '1', '-v', 'raw', '-s', 'OwnCallTest:I'],
      {
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    );
    createInterface({ input: this.log.stdout }).on('line', (line) => this.read(line));
  }

  read(line) {
    const at = Date.now();
    if (!line.startsWith('{')) {
      if (!line.startsWith('-')) this.steps.push({ at, what: line });
      return;
    }
    const note = (what, ago) => {
      this.decoded[what] ??= [];
      const last = this.decoded[what].at(-1) ?? 0;
      // The same moment told twice is one.
      if (at - ago > last + 20) this.decoded[what].push(at - ago);
    };
    Object.values(JSON.parse(line).from).forEach(({ tones, color, moved }) => {
      tones.forEach(({ tone, ago, gap }) => {
        note(`tone:${tone}`, ago);
        if (gap > 0) this.gaps.push({ at, tone, gap });
      });
      if (moved !== undefined) note(`picture:${color}`, moved);
    });
  }

  adb(...args) {
    return execFileSync('adb', ['-s', this.serial, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 256 * 1024 * 1024,
    }).toString();
  }

  shell(command) {
    return this.adb('shell', command).trim();
  }

  allow() {
    ['RECORD_AUDIO', 'CAMERA', 'POST_NOTIFICATIONS'].forEach((permission) =>
      this.shell(`pm grant ${PACKAGE} android.permission.${permission}`)
    );
  }

  /** Starts the app, or brings it to the front; its page, once that is loaded. */
  async openApp() {
    this.shell(`am start -n ${PACKAGE}/.MainActivity`);
    const page = await eventually(
      async () => {
        const view = (await androidDevices(android))
          .find((one) => one.serial() === this.serial)
          ?.webViews()
          .find((each) => each.pkg() === PACKAGE);
        return view?.page().catch(() => undefined);
      },
      { timeout: 90_000 }
    );
    await page.waitForFunction(
      () => window.location.href !== 'about:blank' && document.readyState === 'complete'
    );
    return page;
  }

  /** Starts the call, with its test signals or its own camera; when that was. */
  join(account, room, signals = true) {
    this.room = room;
    const at = Date.now();
    this.shell(
      `am start -n ${SCREEN} --es account '${account}' --es room '${room}' --ez signals ${signals}`
    );
    return at;
  }

  /** Asks what `OwnCallService.ask` knows, such as `hold`; when it was done. */
  async ask(what) {
    const from = Date.now();
    this.shell(`am start -n ${SCREEN} --es ask '${what}'`);
    return (
      await eventually(() => this.said(`asked ${what}`, from), { timeout: 10_000, every: 50 })
    ).at;
  }

  /** Whether Android has the app's camera in use. */
  filming() {
    const [, clients] = this.shell('dumpsys media.camera').split('Active Camera Clients:');
    return clients.split('Allowed user IDs')[0].includes(PACKAGE);
  }

  /**
   * Holds back all that goes out by `ms`, and what goes through adb's ports
   * both ways; of these only `port` when one is named. 0 ends it.
   */
  slow(ms, port) {
    const ways = ['lo', 'wlan0', 'eth0'];
    ways.forEach((way) => this.shell(`tc qdisc del dev ${way} root 2>/dev/null || true`));
    if (!ms) return;
    if (!port) {
      ways.forEach((way) => this.shell(`tc qdisc add dev ${way} root netem delay ${ms}ms`));
      return;
    }
    const some = `prio bands 4 priomap${' 2'.repeat(16)}`;
    this.shell(`tc qdisc add dev lo root handle 1: ${some}`);
    this.shell(`tc qdisc add dev lo parent 1:4 netem delay ${ms}ms`);
    ['dport', 'sport'].forEach((end) =>
      this.shell(
        `tc filter add dev lo parent 1: protocol ip u32 match ip ${end} ${port} 0xffff flowid 1:4`
      )
    );
  }

  /** Tears what is connected through adb's `port`, and lets nothing new through. */
  tear(on, port) {
    this.shell(
      `iptables ${on ? '-I' : '-D'} OUTPUT -p tcp --dport ${port} -j REJECT --reject-with tcp-reset`
    );
  }

  /** Gives what cuts the phone off from everything the app has, and joins it again. */
  async network(homeserver, hosts = []) {
    // Neither the radio alone nor adb's ports alone.
    const ports = [
      new URL(homeserver).port,
      ...(process.env.CUT_PORTS ?? '').split(',').filter(Boolean),
    ];
    const rules = [
      ...ports.flatMap((port) => [
        `OUTPUT -p tcp --dport ${port}`,
        `OUTPUT -p tcp --sport ${port}`,
      ]),
      ...hosts.flatMap((host) => [`OUTPUT -d ${host}`, `INPUT -s ${host}`]),
    ];
    this.adb('root');
    await new Promise((resolve) => {
      setTimeout(resolve, 3_000);
    });
    return (on) => {
      rules.forEach((rule) => this.shell(`iptables ${on ? '-I' : '-D'} ${rule} -j DROP`));
      this.shell(`cmd connectivity airplane-mode ${on ? 'enable' : 'disable'}`);
    };
  }

  /** Lets no new connection to `hosts` through, while those there are go on. */
  holdNew(on, hosts) {
    hosts.forEach((host) =>
      this.shell(
        `iptables ${on ? '-I' : '-D'} OUTPUT -d ${host} -m conntrack --ctstate NEW -j DROP`
      )
    );
  }

  leave() {
    const at = Date.now();
    this.shell(`am start -n ${SCREEN} --ez hangUp true`);
    return at;
  }

  kill() {
    const at = Date.now();
    this.shell(`am force-stop ${PACKAGE}`);
    return at;
  }

  /** The step said after `from`, once it is. */
  said(what, from) {
    return this.steps.find((step) => step.at >= from && step.what.startsWith(what));
  }

  close() {
    this.log.kill();
  }
}
