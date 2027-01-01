// Whether the app's page and a browser of this Mac reach each other without anything between, as a
// call's sound has to: both make a connection of WebRTC's and send a word over it. The Mac gives the
// addresses it has, and the first packet comes from the device.

import { networkInterfaces } from 'node:os';

const pause = (ms) =>
  new Promise((done) => {
    setTimeout(done, ms);
  });
const ADDRESS = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
const TRY = 6_000;

/** What a page that answers runs: takes the offer, and says so once the word came. */
const ANSWER = `
  window.__direct?.one.close();
  const one = new RTCPeerConnection();
  const state = (window.__direct = { one, heard: false });
  one.ondatachannel = ({ channel }) => { channel.onmessage = () => { state.heard = true; channel.send('heard'); }; };
  one.onicegatheringstatechange = () => { if (one.iceGatheringState === 'complete') state.answer = one.localDescription.sdp; };
  one.setRemoteDescription({ type: 'offer', sdp: arguments[0] })
    .then(() => one.createAnswer()).then((answer) => one.setLocalDescription(answer))
    .catch((error) => { state.failed = String(error); });
  setTimeout(() => { state.answer ??= one.localDescription?.sdp; }, 2000);
  return true;`;

/**
 * Throws within `patience` where there is no way, and says what may be wrong after the first try.
 *
 * @param {{ browser: import('playwright-core').Browser, js: (script: string, ...args: unknown[]) => Promise<any>,
 *   address: string, apart: boolean, patience: number, say: (what: string) => void }} options
 */
export const directWay = async ({ browser, js, address, apart, patience, say }) => {
  const own = Object.values(networkInterfaces())
    .flatMap((each) => each ?? [])
    .filter(({ family, internal }) => family === 'IPv4' && !internal)
    .map((one) => one.address);
  if (!own.some((one) => ADDRESS.test(one))) {
    throw new Error('this Mac is in no Wi-Fi or other network of its own: nothing can reach it');
  }
  const context = await browser.newContext({ permissions: ['microphone', 'camera'] });
  try {
    const page = await context.newPage();
    await page.goto(address);
    // Without this a browser hides its addresses behind names that a guest's network does not know.
    await page.evaluate(async () => {
      /** @type {any} */ (window).__mic = await navigator.mediaDevices.getUserMedia({
        audio: true,
      });
    });
    const once = async () => {
      const offer = await page.evaluate(async () => {
        const all = /** @type {any} */ (window);
        all.__one?.close();
        const one = new RTCPeerConnection();
        all.__one = one;
        all.__heard = false;
        const channel = one.createDataChannel('way');
        channel.onopen = () => channel.send('a word');
        channel.onmessage = () => {
          all.__heard = true;
        };
        await one.setLocalDescription(await one.createOffer());
        await new Promise((done) => {
          one.onicegatheringstatechange = () =>
            one.iceGatheringState === 'complete' && done(undefined);
          setTimeout(done, 2_000);
        });
        return one.localDescription.sdp;
      });
      const lines = offer.split('\r\n').filter((line) => {
        if (!line.startsWith('a=candidate:')) return true;
        const [, , protocol, , where] = line.split(' ');
        return protocol.toLowerCase() === 'udp' && own.includes(where);
      });
      if (!lines.some((line) => line.startsWith('a=candidate:'))) {
        throw new Error('the browser of this Mac gives no address of its network');
      }
      // An address kept for examples: nobody answers there.
      const given = lines.map((line) =>
        apart && line.startsWith('a=candidate:')
          ? line.split(' ').with(4, '192.0.2.1').join(' ')
          : line
      );
      await js(ANSWER, given.join('\r\n'));
      const end = Date.now() + TRY;
      let answered = false;
      while (Date.now() < end) {
        const state = await js(
          'const { answer, heard, failed } = window.__direct; return { answer, heard, failed };'
        );
        if (state.failed) throw new Error(`the app's page takes no connection: ${state.failed}`);
        if (state.answer && !answered) {
          answered = true;
          // Where the device is, this Mac learns from its packets alone.
          const sdp = state.answer.replace(/^a=candidate:.*\r\n/gm, '');
          await page.evaluate(
            (text) =>
              /** @type {any} */ (window).__one.setRemoteDescription({ type: 'answer', sdp: text }),
            sdp
          );
        }
        if (state.heard && (await page.evaluate(() => /** @type {any} */ (window).__heard)))
          return true;
        await pause(200);
      }
      return false;
    };
    const until = Date.now() + patience;
    let told = false;
    while (Date.now() < until) {
      if (await once()) return;
      if (!told) {
        told = true;
        say(
          [
            'NO DIRECT WAY between the iPad and this Mac yet. It is tried again meanwhile. Look at this:',
            '  1. Both have to be in the same Wi-Fi.',
            '  2. If the iPad asks whether Dirac Calls may find devices in the local network: Allow.',
            '  3. If the Mac asks about incoming connections: Allow. Its firewall must not block all of them.',
            '  4. No VPN on either.',
            "  5. A guest's or hotel's Wi-Fi keeps its devices apart: then it cannot work in this network.",
            "     A telephone's hotspot for both is a way out.",
          ].join('\n')
        );
      }
    }
    throw new Error(
      'NO DIRECT WAY between the device and this Mac: nobody would be heard. Nothing was tried'
    );
  } finally {
    await js('window.__direct?.one.close(); window.__direct = undefined; return true;').catch(
      () => {}
    );
    await context.close();
  }
};
