// Stands in for `src/backend/webTransport.ts` where a page runs the real app
// on the mock backend: a build that has it in that module's place (the
// harness suites' and the screen comparison's) starts the app as in a
// browser, and the app's own client talks to the backend the page chose.

import type { Transport } from '../../src/backend/client';
import type { Down, FileRef, Up } from '../../src/backend/protocol.gen';
import type { BackendClaim, WebTransportOptions } from '../../src/backend/webTransport.app';

type Player = {
  connect: () => Transport;
  /** Fails or holds the start, as a browser that cannot run the backend. */
  claim?: () => Promise<BackendClaim>;
  /** Given what each start listens to: that its backend waits, stopped or was updated. */
  started?: (listening: WebTransportOptions) => void;
};

let player: Player | undefined;

/** Has the app that starts on this page talk to what `next` connects to. */
export const playTransport = (next: Player): void => {
  player = next;
};

export const sharedWorkersAvailable = (): boolean => true;

export const claimBackend = (): Promise<BackendClaim> =>
  player?.claim?.() ?? Promise.resolve('mine');

export class WebTransport implements Transport {
  onMessage: (down: Down) => void = () => undefined;

  private readonly link: Transport;

  constructor(options?: WebTransportOptions) {
    if (!player) throw new Error('This page plays no backend');
    if (options) player.started?.(options);
    this.link = player.connect();
    this.link.onMessage = (down) => this.onMessage(down);
  }

  send(up: Up): void {
    this.link.send(up);
  }

  stage(account: string | undefined, file: Blob, signIn?: string): Promise<FileRef> {
    return this.link.stage(account, file, signIn);
  }
}
