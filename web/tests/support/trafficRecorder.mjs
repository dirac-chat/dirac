// Records every connection a browser opens, for the suites that check what a
// page contacts: an HTTP proxy the browser is launched behind, loopback
// included, so that requests of pages, frames, workers and the browser itself
// all pass it, and a stand-in for RTCPeerConnection in every frame, which
// reports what WebRTC is configured with, the candidates it offers and gets,
// and the pair it connects over. Hosts on loopback are passed on, so the
// test's own servers answer; any other host is refused, unless the suite
// routes it (to a stand-in, or on purpose to the host itself), so that a test
// never reaches the internet by accident, and recorded all the same.

import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** `host:port` of a CONNECT target or a URL, with the port spelled out. */
const hostPort = (url) => {
  const port = url.port || (url.protocol === 'https:' || url.protocol === 'wss:' ? '443' : '80');
  return `${url.hostname}:${port}`;
};

/**
 * Starts the proxy. `phase` names what the suite is doing; each record
 * carries the phase it happened in. `route`, given a tunnel's host and port,
 * may name where it goes instead (`[host, port]`, a stand-in or the host
 * itself): any other host than loopback is refused without it.
 */
export const trafficRecorder = async (
  /** @type {{ route?: (host: string, port: number) => [string, number] | undefined }} */ {
    route,
  } = {}
) => {
  /** @type {{ phase: string, kind: string, target: string, path?: string, method?: string }[]} */
  const seen = [];
  const state = { phase: 'start' };
  const record = (entry) => seen.push({ phase: state.phase, ...entry });

  const server = http.createServer((incoming, outgoing) => {
    let target;
    try {
      target = new URL(incoming.url ?? '');
    } catch {
      outgoing.writeHead(400).end();
      return;
    }
    record({
      kind: 'http',
      method: incoming.method,
      target: hostPort(target),
      path: target.pathname,
    });
    if (!LOOPBACK.has(target.hostname)) {
      outgoing.writeHead(502, { 'content-type': 'text/plain' }).end('refused by the test');
      return;
    }
    const headers = { ...incoming.headers };
    delete headers['proxy-connection'];
    const passed = http.request(target, { method: incoming.method, headers }, (reply) => {
      outgoing.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(outgoing);
    });
    passed.on('error', () => outgoing.destroy());
    outgoing.once('close', () => passed.destroy());
    incoming.pipe(passed);
  });

  // A WebSocket to a plain address may come as an upgrade of an absolute
  // request; pass it on as raw bytes.
  server.on('upgrade', (incoming, socket, head) => {
    let target;
    try {
      target = new URL(incoming.url ?? '');
    } catch {
      socket.destroy();
      return;
    }
    record({ kind: 'upgrade', method: 'GET', target: hostPort(target), path: target.pathname });
    if (!LOOPBACK.has(target.hostname)) {
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      return;
    }
    const upstream = net.connect(Number(target.port || 80), target.hostname, () => {
      const lines = [`${incoming.method} ${target.pathname}${target.search} HTTP/1.1`];
      for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
        if (incoming.rawHeaders[i].toLowerCase() !== 'proxy-connection') {
          lines.push(`${incoming.rawHeaders[i]}: ${incoming.rawHeaders[i + 1]}`);
        }
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });

  // HTTPS, WSS and WebSockets the browser tunnels.
  server.on('connect', (incoming, socket, head) => {
    const target = new URL(`http://${incoming.url}`);
    record({ kind: 'connect', target: hostPort(target) });
    /** @type {[string, number] | undefined} */
    const routed = LOOPBACK.has(target.hostname)
      ? [target.hostname.replace(/^\[|\]$/g, ''), Number(target.port)]
      : route?.(target.hostname, Number(target.port || 443));
    if (!routed) {
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      return;
    }
    const upstream = net.connect(routed[1], routed[0], () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (typeof address !== 'object' || !address) throw new Error('the recorder has no port');
  const proxy = `http://127.0.0.1:${address.port}`;

  /** @type {{ phase: string, frame?: string, kind: string, [key: string]: unknown }[]} */
  const rtc = [];

  /**
   * Launch arguments that send everything through the proxy: Chromium leaves
   * loopback out of a proxy unless told otherwise.
   */
  const browserArgs = [`--proxy-server=${proxy}`, '--proxy-bypass-list=<-loopback>'];

  /** Records WebRTC in every frame of `context`'s pages. */
  const watchRtc = async (context) => {
    await context.exposeBinding('__diracRecordRtc', ({ frame }, entry) => {
      rtc.push({ phase: state.phase, frame: frame?.url(), ...entry });
    });
    await context.addInitScript(() => {
      const Native = window.RTCPeerConnection;
      if (!Native) return;
      const report = (entry) => {
        try {
          // @ts-ignore: the binding the recorder adds
          window.__diracRecordRtc?.(entry);
        } catch {
          // A frame going away takes its reports with it.
        }
      };
      const config = (given) => ({
        kind: 'config',
        policy: given?.iceTransportPolicy ?? 'all',
        servers: (given?.iceServers ?? []).flatMap((server) =>
          Array.isArray(server.urls) ? server.urls : [server.urls]
        ),
      });
      const candidates = (sdp) =>
        String(sdp ?? '')
          .split(/\r?\n/)
          .filter((line) => line.startsWith('a=candidate:'))
          .map((line) => line.slice(2));
      class Recorded extends Native {
        constructor(given) {
          super(given);
          report(config(given));
          this.addEventListener('icecandidate', (event) => {
            if (event.candidate?.candidate) {
              report({ kind: 'local', candidate: event.candidate.candidate });
            }
          });
          this.addEventListener('connectionstatechange', async () => {
            if (this.connectionState !== 'connected') return;
            const stats = await this.getStats();
            const all = [...stats.values()];
            all
              .filter((entry) => entry.type === 'transport' && entry.selectedCandidatePairId)
              .forEach((transport) => {
                const pair = stats.get(transport.selectedCandidatePairId);
                const local = pair && stats.get(pair.localCandidateId);
                const remote = pair && stats.get(pair.remoteCandidateId);
                const describe = (candidate) =>
                  candidate && {
                    type: candidate.candidateType,
                    address: candidate.address ?? candidate.ip,
                    port: candidate.port,
                    protocol: candidate.protocol,
                    relayProtocol: candidate.relayProtocol,
                    url: candidate.url,
                  };
                report({ kind: 'pair', local: describe(local), remote: describe(remote) });
              });
          });
        }

        setConfiguration(given) {
          report(config(given));
          return super.setConfiguration(given);
        }

        addIceCandidate(candidate) {
          if (candidate?.candidate) report({ kind: 'remote', candidate: candidate.candidate });
          return super.addIceCandidate(candidate);
        }

        setRemoteDescription(description) {
          candidates(description?.sdp).forEach((candidate) =>
            report({ kind: 'remote', candidate })
          );
          return super.setRemoteDescription(description);
        }

        setLocalDescription(description) {
          candidates(description?.sdp).forEach((candidate) => report({ kind: 'local', candidate }));
          return super.setLocalDescription(description);
        }
      }
      window.RTCPeerConnection = Recorded;
      // @ts-ignore: the old name some code still uses
      if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = Recorded;
    });
  };

  return {
    proxy,
    browserArgs,
    watchRtc,
    seen,
    rtc,
    /** Names what happens from now on. */
    set phase(name) {
      state.phase = name;
    },
    get phase() {
      return state.phase;
    },
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
};
