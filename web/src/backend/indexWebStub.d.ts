// The shape of the generated search index module (`backend/index-web`, built
// into `web/backend-pkg`). The type check resolves `dirac-index-web` to this
// file when the module has not been built; keep it equal to what the build
// generates.

export class IndexDb {
  static open(directory: string): Promise<IndexDb>;

  handle(op: string): string;

  close(): void;

  destroy(): void;

  free(): void;
}

export function indexDirectory(location: string): string;

export function indexLock(directory: string): string;

export default function init(input?: unknown): Promise<unknown>;
