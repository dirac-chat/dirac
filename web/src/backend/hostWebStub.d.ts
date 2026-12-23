// The shape of the generated web host module (`backend/host-web`, built into
// `web/backend-pkg`). The type check resolves `dirac-host-web` to this file
// when the module has not been built; keep it equal to what the build
// generates.

export class Worker {
  static start(name: string, build: string, alone: boolean): Promise<Worker>;

  shutdown(): Promise<void>;

  renewingSession(): boolean;

  watchRenewals(tell: (on: boolean) => void): void;

  connect(id: number, send: (down: unknown) => void): void;

  disconnect(id: number): void;

  receive(id: number, message: unknown): void;
  showAccount(account: string): void;

  putFile(tab: number, id: string, data: Uint8Array): void;

  dropFile(id: string): void;

  free(): void;
}

/** Takes the port to the account's search index worker. */
export function attachIndex(port: MessagePort): void;

/** The tab ended the account's index worker and starts another. */
export function detachIndex(): void;

/** The tab ended the third index worker in a row: the index fails here. */
export function failIndex(): void;

export default function init(input?: unknown): Promise<unknown>;
