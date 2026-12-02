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
