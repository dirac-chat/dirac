// The script of every backend worker. The worker's name says what it runs:
// the hub, or one account. See `webTransport.ts` for the tab's side.

import init, { Worker as Backend } from 'dirac-host-web';

type TabPort = {
  postMessage(message: unknown): void;
  onmessage: ((event: MessageEvent) => void) | null;
};

type WorkerScope = {
  name: string;
  onconnect?: ((event: MessageEvent) => void) | null;
  navigator: Navigator;
};

const scope = globalThis as unknown as WorkerScope & TabPort;

let backend: Backend | undefined;
let failure: string | undefined;
let nextId = 1;
/** Tabs that connected before the backend was ready. */
const early: Array<() => void> = [];

const attach = (port: TabPort) => {
  const id = nextId;
  nextId += 1;
  let connected = false;
  const connect = () => {
    if (failure !== undefined) {
      port.postMessage({ t: 'fatal', error: failure });
      return;
    }
    backend?.connect(id, (down: unknown) => port.postMessage(down));
    connected = true;
  };
  const queued: unknown[] = [];
  // A file the tab hands over is kept for the command that names it; every
  // other message is the protocol's.
  const handle = (message: unknown) => {
    const file = message as { t?: string; id?: string; data?: ArrayBuffer };
    if (file?.t === 'file' && typeof file.id === 'string' && file.data) {
      backend?.putFile(file.id, new Uint8Array(file.data));
      return;
    }
    backend?.receive(id, message);
  };

  // eslint-disable-next-line no-param-reassign
  port.onmessage = (event) => {
    const message = event.data;
    if (message?.t === 'attach') {
      // The tab holds this lock for as long as it lives. Getting it means
      // the tab is gone.
      scope.navigator.locks?.request(message.lock, () => backend?.disconnect(id));
      return;
    }
    if (connected) handle(message);
    else queued.push(message);
  };

  const start = () => {
    connect();
    queued.splice(0).forEach(handle);
  };
  if (backend || failure !== undefined) start();
  else early.push(start);
};

if ('onconnect' in scope) {
  // A shared worker: every tab arrives as a port.
  scope.onconnect = (event) => attach((event as MessageEvent & { ports: TabPort[] }).ports[0]);
} else {
  // A dedicated worker: the one tab that made it is the port.
  attach(scope);
}

init()
  .then(() => Backend.start(scope.name))
  .then(
    (started) => {
      backend = started;
    },
    (error) => {
      failure = String(error?.message ?? error);
    }
  )
  .then(() => early.splice(0).forEach((start) => start()));
