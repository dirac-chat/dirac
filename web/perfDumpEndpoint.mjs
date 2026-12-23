import fs from 'node:fs';
import path from 'node:path';

/** The most one dump may weigh: many times what the probe keeps. */
export const DUMP_LIMIT = 64 * 1024 * 1024;

/** Whether a request comes from a page of this server, or from no page at all (a script). */
const ownPage = ({ origin, host }) => origin === undefined || URL.parse(origin)?.host === host;

/**
 * Dev and preview servers only: accepts the dumps that the page's perf probe sends
 * (`__diracPerf.save(label)`) and writes them to perf/dumps/. They hold no message content.
 */
export function perfDumpEndpoint(directory = path.resolve('perf/dumps')) {
  const handler = (req, res, next) => {
    if (!req.url?.startsWith('/__perf/dump')) {
      next();
      return;
    }
    const refuse = (status) => {
      res.writeHead(status, { Connection: 'close' });
      res.end();
    };
    if (req.method !== 'POST') {
      refuse(405);
      return;
    }
    if (!ownPage(req.headers)) {
      refuse(403);
      return;
    }
    let chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes <= DUMP_LIMIT) chunks.push(chunk);
      else if (chunks.length > 0) {
        chunks = [];
        refuse(413);
      }
    });
    req.on('end', () => {
      if (bytes > DUMP_LIMIT) return;
      const label = (new URL(req.url, 'http://x').searchParams.get('label') || 'dump')
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .slice(0, 100);
      fs.mkdirSync(directory, { recursive: true });
      const file = path.join(
        directory,
        `${new Date().toISOString().replace(/[:.]/g, '-')}-${label}.json`
      );
      fs.writeFileSync(file, Buffer.concat(chunks));
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ file: path.relative(path.resolve(), file) }));
    });
  };
  return {
    name: 'vite-plugin-perf-dump',
    configureServer(server) {
      server.middlewares.use(handler);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler);
    },
  };
}
