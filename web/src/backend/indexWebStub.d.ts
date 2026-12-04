// The shape of the generated search index module (`backend/index-web`, built
// into `web/backend-pkg`). The type check resolves `dirac-index-web` to this
// file when the module has not been built; keep it equal to what the build
// generates.

export class IndexDb {
  handle(op: string): string;

  close(): void;

  revoke(): void;

  destroy(): void;

  free(): void;
}

export const IndexPool: {
  prepare(directory: string): Promise<{
    open(key: Uint8Array): IndexDb;
    free(): void;
  }>;
};

export function indexDirectory(location: string): string;

export function indexLock(directory: string): string;

export default function init(input?: unknown): Promise<unknown>;
