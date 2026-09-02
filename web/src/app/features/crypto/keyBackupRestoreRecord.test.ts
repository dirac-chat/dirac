import test from 'node:test';
import assert from 'node:assert/strict';
import { MatrixClient } from 'matrix-js-sdk';
import { CryptoApi, KeyBackupInfo } from 'matrix-js-sdk/lib/crypto-api';
import {
  getRestoredBackupVersion,
  isBackupRestored,
  markBackupRestored,
  restoreKeyBackupOnce,
} from './keyBackupRestoreRecord';

const g = globalThis as { localStorage?: unknown };

const withStorage = async (
  mode: 'ok' | 'missing' | 'throws',
  fn: (store: Map<string, string>) => Promise<void> | void
) => {
  const original = g.localStorage;
  const store = new Map<string, string>();
  if (mode === 'ok') {
    g.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    };
  } else if (mode === 'throws') {
    g.localStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
  } else {
    delete g.localStorage;
  }
  try {
    await fn(store);
  } finally {
    if (original === undefined) delete g.localStorage;
    else g.localStorage = original;
  }
};

const mxFor = (userId: string | null) => ({ getUserId: () => userId } as unknown as MatrixClient);

const info = (version: string | undefined): KeyBackupInfo =>
  ({ version, algorithm: 'x', auth_data: {} } as unknown as KeyBackupInfo);

type FakeCryptoOptions = {
  // Server's current backup version.
  version: string | undefined;
  // Version the cached decryption key belongs to (what the SDK would restore
  // and upload to). Defaults to `version`.
  activeVersion?: string | null;
  matchesDecryptionKey?: boolean;
  result?: { imported: number; total: number };
  delayMs?: number;
  fail?: boolean;
};

const fakeCrypto = (opts: FakeCryptoOptions) => {
  let calls = 0;
  const crypto = {
    getKeyBackupInfo: async () => info(opts.version),
    isKeyBackupTrusted: async () => ({
      trusted: true,
      matchesDecryptionKey: opts.matchesDecryptionKey ?? true,
    }),
    getActiveSessionBackupVersion: async () =>
      opts.activeVersion === undefined ? opts.version ?? null : opts.activeVersion,
    restoreKeyBackup: async (o: { progressCallback?: (p: unknown) => void }) => {
      calls += 1;
      if (opts.fail) throw new Error('network');
      o.progressCallback?.({ stage: 'fetch' });
      if (opts.delayMs) {
        await new Promise<void>((r) => {
          setTimeout(r, opts.delayMs);
        });
      }
      return opts.result ?? { imported: 40, total: 42 };
    },
  } as unknown as CryptoApi;
  return { crypto, calls: () => calls };
};

test('record is per user and survives only while storage does', async () => {
  await withStorage('ok', (store) => {
    const mx = mxFor('@a:x');
    assert.equal(getRestoredBackupVersion(mx), undefined);
    assert.equal(isBackupRestored(mx, info('3')), false);
    markBackupRestored(mx, '3');
    assert.equal(getRestoredBackupVersion(mx), '3');
    assert.equal(isBackupRestored(mx, info('3')), true);
    assert.equal(isBackupRestored(mx, info('4')), false, 'a new backup version restores again');
    assert.equal(isBackupRestored(mx, info(undefined)), false);
    assert.equal(isBackupRestored(mx, null), false);
    assert.equal(isBackupRestored(mxFor('@b:x'), info('3')), false, 'other user, other record');
    assert.deepEqual([...store.keys()], ['dirac_key_backup_restored:@a:x']);
    // Nothing recorded without a version or a user.
    markBackupRestored(mx, undefined);
    markBackupRestored(mxFor(null), '9');
    assert.equal(store.size, 1);
  });
});

test('storage that is missing or throws degrades to "not restored"', async () => {
  await withStorage('missing', () => {
    const mx = mxFor('@a:x');
    markBackupRestored(mx, '3');
    assert.equal(isBackupRestored(mx, info('3')), false);
  });
  await withStorage('throws', () => {
    const mx = mxFor('@a:x');
    markBackupRestored(mx, '3');
    assert.equal(isBackupRestored(mx, info('3')), false);
  });
});

test('restoreKeyBackupOnce restores, records the version, and forwards progress', async () => {
  await withStorage('ok', async () => {
    const mx = mxFor('@a:x');
    const { crypto, calls } = fakeCrypto({ version: '7' });
    const progress: unknown[] = [];
    await restoreKeyBackupOnce({ mx, crypto, onProgress: (p) => progress.push(p) });
    assert.equal(calls(), 1);
    assert.deepEqual(progress, [{ stage: 'fetch' }]);
    assert.equal(isBackupRestored(mx, info('7')), true);
  });
});

test('an empty backup counts as restored; partial import failures do not block the record', async () => {
  await withStorage('ok', async () => {
    const mx = mxFor('@a:x');
    await restoreKeyBackupOnce({
      mx,
      crypto: fakeCrypto({ version: '1', result: { imported: 0, total: 0 } }).crypto,
    });
    assert.equal(isBackupRestored(mx, info('1')), true);
    await restoreKeyBackupOnce({
      mx,
      crypto: fakeCrypto({ version: '2', result: { imported: 1, total: 5000 } }).crypto,
    });
    assert.equal(isBackupRestored(mx, info('2')), true);
  });
});

test('nothing is recorded when the restore imported nothing from a non-empty backup', async () => {
  await withStorage('ok', async () => {
    const mx = mxFor('@a:x');
    await restoreKeyBackupOnce({
      mx,
      crypto: fakeCrypto({ version: '7', result: { imported: 0, total: 5000 } }).crypto,
    });
    assert.equal(isBackupRestored(mx, info('7')), false);
  });
});

test('nothing is recorded when the cached key is not for the current backup', async () => {
  await withStorage('ok', async () => {
    const mx = mxFor('@a:x');
    // Another device created version 8; this device still holds the key for 7
    // and the SDK restored 7. Recording 8 would suppress every later restore
    // while the per-session downloader is inactive too.
    await restoreKeyBackupOnce({
      mx,
      crypto: fakeCrypto({ version: '8', activeVersion: '7', matchesDecryptionKey: false }).crypto,
    });
    assert.equal(isBackupRestored(mx, info('8')), false);
    assert.equal(getRestoredBackupVersion(mx), undefined);
    // Key matches but the device is not uploading to this version either.
    await restoreKeyBackupOnce({
      mx,
      crypto: fakeCrypto({ version: '8', activeVersion: null }).crypto,
    });
    assert.equal(getRestoredBackupVersion(mx), undefined);
  });
});

test('concurrent callers share one restore; a later call restores again', async () => {
  await withStorage('ok', async () => {
    const mx = mxFor('@a:x');
    const { crypto, calls } = fakeCrypto({ version: '7', delayMs: 10 });
    await Promise.all([
      restoreKeyBackupOnce({ mx, crypto }),
      restoreKeyBackupOnce({ mx, crypto }),
      restoreKeyBackupOnce({ mx, crypto }),
    ]);
    assert.equal(calls(), 1);
    await restoreKeyBackupOnce({ mx, crypto });
    assert.equal(calls(), 2, 'the in-flight entry is released after completion');
  });
});

test('a failed restore records nothing and releases the in-flight slot', async () => {
  await withStorage('ok', async () => {
    const mx = mxFor('@a:x');
    const { crypto } = fakeCrypto({ version: '7', fail: true });
    await assert.rejects(restoreKeyBackupOnce({ mx, crypto }), /network/);
    assert.equal(isBackupRestored(mx, info('7')), false);
    await assert.rejects(restoreKeyBackupOnce({ mx, crypto }), /network/, 'retried, not stuck');
  });
});
