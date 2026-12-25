import test from 'node:test';
import assert from 'node:assert/strict';
import { wasmBroken, wasmTrapped } from './wasmBroken';

const HEAD = [0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0];
const run = (bytes: number[], imports?: WebAssembly.Imports): unknown => {
  const module = new WebAssembly.Module(new Uint8Array([...HEAD, ...bytes]));
  try {
    (new WebAssembly.Instance(module, imports).exports.f as () => void)();
  } catch (error) {
    return error;
  }
  return assert.fail('it throws');
};

test('a trap, a stack that ran out and an exception that went through break the backend', () => {
  const trap = run([3, 2, 1, 0, 7, 5, 1, 1, 102, 0, 0, 10, 5, 1, 3, 0, 0, 11]);
  assert.ok(trap instanceof WebAssembly.RuntimeError);
  assert.equal(wasmBroken(trap), true);
  assert.equal(wasmTrapped(trap), true);

  const endless = run([3, 2, 1, 0, 7, 5, 1, 1, 102, 0, 0, 10, 6, 1, 4, 0, 16, 0, 11]);
  assert.equal(endless instanceof WebAssembly.RuntimeError, false);
  assert.equal(wasmBroken(endless), true);
  assert.equal(wasmTrapped(endless), true);

  const thrown = new Error('from an import');
  const through = run(
    [2, 7, 1, 1, 109, 1, 102, 0, 0, 3, 2, 1, 0, 7, 5, 1, 1, 102, 0, 1, 10, 6, 1, 4, 0, 16, 0, 11],
    {
      m: {
        f: () => {
          throw new Error(thrown.message);
        },
      },
    }
  );
  assert.equal((through as Error).message, thrown.message);
  assert.equal(wasmBroken(through), true);
  // A promise rejected with it says nothing of the backend.
  assert.equal(wasmTrapped(through), false);
});

test('as Firefox and Safari report them', () => {
  assert.equal(wasmBroken({ name: 'InternalError', message: 'too much recursion' }), true);
  assert.equal(
    wasmBroken({ name: 'Error', message: 'x', stack: 'f@http://a/b.wasm:wasm-function[7]:0x1a\n' }),
    true
  );
  assert.equal(
    wasmBroken({ name: 'Error', message: 'x', stack: '<?>.wasm-function[7]@[wasm code]' }),
    true
  );
});

test('an error of the worker’s own code leaves the backend whole', () => {
  assert.equal(wasmBroken(new Error('plain')), false);
  assert.equal(wasmBroken(new RangeError('Invalid array length')), false);
  assert.equal(wasmBroken(undefined), false);
  assert.equal(wasmBroken('a text'), false);
});
