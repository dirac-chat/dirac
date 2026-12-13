import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  cliVersion,
  lockedVersion,
  MODULES,
  SHIPPED_LIMIT,
  sizeProblem,
  stackLayout,
  stackProblem,
  WASM_OPT,
  WASM_STACK,
} from "./build-backend-web.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("reads a locked version out of a lock file", () => {
  const lock = [
    "[[package]]",
    'name = "wasm-bindgen-futures"',
    'version = "0.4.50"',
    "",
    "[[package]]",
    'name = "wasm-bindgen"',
    'version = "0.2.100"',
    'source = "registry+https://github.com/rust-lang/crates.io-index"',
    "",
  ].join("\n");
  assert.equal(lockedVersion(lock, "wasm-bindgen"), "0.2.100");
  assert.equal(
    lockedVersion(lock.replaceAll("\n", "\r\n"), "wasm-bindgen"),
    "0.2.100"
  );
  assert.throws(
    () => lockedVersion(lock, "wasm-bindgen-cli"),
    /not in the lock file/
  );
});

test("reads the version the command reports", () => {
  assert.equal(cliVersion("wasm-bindgen 0.2.100\n"), "0.2.100");
  assert.equal(
    cliVersion("wasm-bindgen 0.2.100 (abc123 2025-01-01)"),
    "0.2.100"
  );
  assert.equal(cliVersion(""), undefined);
});

test("the backend lock file names a wasm-bindgen version", () => {
  const lock = readFileSync(join(repoRoot, "backend/Cargo.lock"), "utf8");
  assert.match(lockedVersion(lock, "wasm-bindgen"), /^\d+\.\d+\.\d+$/);
});

test("the shipped module stays under what the web deployment accepts", () => {
  const cloudflare = 25 * 1024 * 1024;
  assert.ok(SHIPPED_LIMIT < cloudflare);
  assert.equal(sizeProblem(SHIPPED_LIMIT), undefined);
  assert.equal(sizeProblem(15_503_440), undefined);
  const problem = sizeProblem(29_252_992);
  assert.match(problem, /27\.90 MiB \(29252992 bytes\), over the 24\.00 MiB/);
  assert.match(
    problem,
    /Cloudflare Workers, which refuses any file over 25 MiB/
  );
  assert.match(sizeProblem(SHIPPED_LIMIT + 1), /over the 24\.00 MiB/);
});

test("the shipped backend module goes through a pinned wasm-opt", () => {
  const { devDependencies } = JSON.parse(
    readFileSync(join(repoRoot, "web/package.json"), "utf8")
  );
  // Another version may write another module, or refuses a flag.
  assert.match(devDependencies.binaryen, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(
    MODULES.filter((m) => m.wasmOpt).map((m) => m.crate),
    ["dirac-host-web"]
  );
  // These make the compressed module, which is what is downloaded, larger.
  assert.ok(!WASM_OPT.some((flag) => /^-O([s-z2-4]|$)/.test(flag)));
});

test("each module is named in a refusal, and both are built", () => {
  assert.match(
    sizeProblem(SHIPPED_LIMIT + 1, SHIPPED_LIMIT, "search index module"),
    /^The search index module is/
  );
  assert.deepEqual(
    MODULES.map((m) => m.crate),
    ["dirac-host-web", "dirac-index-web"]
  );
});

/** A module with the given globals and data segments, as bytes. */
function module({ globals = [], data = [] }) {
  const uleb = (n) => {
    const out = [];
    do {
      let byte = n & 0x7f;
      n >>>= 7;
      if (n) byte |= 0x80;
      out.push(byte);
    } while (n);
    return out;
  };
  const sleb = (n) => {
    const out = [];
    for (;;) {
      const byte = n & 0x7f;
      n >>= 7;
      if ((n === 0 && !(byte & 0x40)) || (n === -1 && byte & 0x40)) {
        out.push(byte);
        return out;
      }
      out.push(byte | 0x80);
    }
  };
  const section = (id, items) => {
    const body = [...uleb(items.length), ...items.flat()];
    return [id, ...uleb(body.length), ...body];
  };
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  return Uint8Array.from([
    ...header,
    // A type section, skipped.
    ...section(1, [[0x60, 0x00, 0x00]]),
    ...section(
      6,
      globals.map(({ type = 0x7f, mutable, value }) => [
        type,
        mutable ? 1 : 0,
        0x41,
        ...sleb(value),
        0x0b,
      ])
    ),
    ...section(
      11,
      data.map((segment) =>
        segment === "passive"
          ? [0x01, 0x02, 0xaa, 0xbb]
          : [0x00, 0x41, ...sleb(segment), 0x0b, 0x01, 0xcc]
      )
    ),
  ]);
}

test("reads where a module's stack and data start", () => {
  const layout = stackLayout(
    module({
      globals: [
        { mutable: true, value: WASM_STACK },
        { mutable: false, value: 7 },
      ],
      data: ["passive", WASM_STACK + 4096, WASM_STACK],
    })
  );
  assert.deepEqual(layout, { stack: WASM_STACK, data: WASM_STACK });
  assert.equal(stackProblem(layout), undefined);
  // An immutable global before the stack pointer is not it.
  assert.equal(
    stackLayout(
      module({
        globals: [
          { mutable: false, value: 3 },
          { mutable: true, value: 65536 },
        ],
      })
    ).stack,
    65536
  );
});

test("a module whose stack is not the one measured is refused", () => {
  assert.match(
    stackProblem({ stack: 65536, data: 65536 }),
    /stack is 65536 bytes, not the 1048576/
  );
  assert.match(
    stackProblem({ stack: WASM_STACK, data: 1024 }),
    /data starts at 1024, inside its stack/
  );
  assert.match(stackProblem({ stack: undefined, data: undefined }), /not the/);
});

