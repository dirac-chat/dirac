#!/usr/bin/env node
// Builds the backend for the web client: `backend/host-web` compiled to
// WebAssembly, with its JavaScript bindings, into `web/backend-pkg`, and
// beside it `backend/index-web`, the search index, which runs in a worker of
// its own. The web client does not build or run without them.
//
// The search index's module holds SQLite, compiled from C: the build needs
// clang, with its WebAssembly target (any clang from a distribution has it).
//
//   node scripts/build-backend-web.mjs [--fast] [--names] [--stack-meter]
//   node scripts/build-backend-web.mjs --wasm-bindgen-version
//
// --fast  skips link-time optimization and wasm-opt. The module is several
//         times larger and somewhat slower, and builds in a fraction of the
//         time. It keeps the function names a browser shows in stack traces
//         and profiles, which the shipped build leaves out. For development
//         only.
// --names keeps those names in an otherwise shipped build, to read a stack
//         trace of the shipped module with: its functions have the same
//         numbers. Never shipped.
// --stack-meter
//         builds the backend module to measure its stack: each account
//         worker writes the most it used to its console, and fails past half
//         (`stack_meter` in backend/host-web/src/lib.rs). Never shipped.
// --wasm-bindgen-version
//         prints the wasm-bindgen version the build needs, and builds nothing.
//
// Needs the Rust toolchain named in backend/rust-toolchain.toml (rustup
// installs it on first use) and the wasm-bindgen command in the version the
// backend is locked to; the script says how to install it when it is missing.
// A shipped build also needs the web client's npm packages, for wasm-opt.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FILE_LIMIT, MiB } from "./web-dist-files.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The most the shipped module may weigh: what any file of the web client's
 * deployment may (see check-web-dist.mjs). Checked here as well, so a module
 * that grows stops its own build.
 */
export const SHIPPED_LIMIT = FILE_LIMIT;

/**
 * What wasm-opt does to the shipped backend module: it folds functions that
 * are the same, or the same but for a constant, into one, and drops what that
 * leaves unused. Rust writes thousands of such functions, for each type a
 * generic one is used with. Its own "optimize for size" is not used: it makes
 * a module that is larger once compressed, as it is downloaded.
 */
export const WASM_OPT = [
  // What browsers are given already: Rust's own defaults for WebAssembly and
  // what wasm-bindgen adds.
  "--enable-bulk-memory",
  "--enable-multivalue",
  "--enable-mutable-globals",
  "--enable-nontrapping-float-to-int",
  "--enable-reference-types",
  "--enable-sign-ext",
  "-O1",
  "--duplicate-function-elimination",
  "--remove-unused-module-elements",
  "--merge-similar-functions",
];

/** The crates built, each with the module wasm-bindgen writes for it. */
export const MODULES = [
  {
    crate: "dirac-host-web",
    file: "dirac_host_web",
    name: "backend module",
    wasmOpt: true,
  },
  {
    crate: "dirac-index-web",
    file: "dirac_index_web",
    name: "search index module",
  },
];

/** Why a shipped module of this many bytes is refused, or nothing. */
export function sizeProblem(
  bytes,
  limit = SHIPPED_LIMIT,
  name = "backend module"
) {
  if (bytes <= limit) return undefined;
  const mib = (n) => `${(n / MiB).toFixed(2)} MiB`;
  return (
    `The ${name} is ${mib(bytes)} (${bytes} bytes), over the ${mib(
      limit
    )} the shipped ` +
    `build allows.\nThe web client is deployed to Cloudflare Workers, which refuses any file ` +
    `over 25 MiB, so this module could not be deployed. Find what grew before raising the limit.`
  );
}

/**
 * The stack the backend module must have, in bytes: what Rust's linker
 * gives a WebAssembly module, which the browser cannot grow. The stack
 * comes first in memory, so that running past it traps instead of
 * overwriting the module's data.
 */
export const WASM_STACK = 1024 * 1024;

/** An unsigned or signed LEB128 number at `at`, and where it ends. */
function leb(bytes, at, signed = false) {
  let value = 0n;
  let shift = 0n;
  let byte;
  do {
    byte = bytes[at++];
    value |= BigInt(byte & 0x7f) << shift;
    shift += 7n;
  } while (byte & 0x80);
  if (signed && byte & 0x40) value -= 1n << shift;
  return [Number(value), at];
}

/** The value of a constant expression `i32.const N; end`, or undefined. */
function i32Const(bytes, at) {
  if (bytes[at] !== 0x41) return [undefined, at];
  const [value, end] = leb(bytes, at + 1, true);
  return bytes[end] === 0x0b ? [value, end + 1] : [undefined, end];
}

/**
 * Where a module's stack starts (the initial value of its stack pointer,
 * the first mutable i32 global it defines) and where its data starts (the
 * lowest offset of an active data segment).
 */
export function stackLayout(bytes) {
  let stack;
  let data;
  let at = 8;
  while (at < bytes.length) {
    const id = bytes[at];
    const [size, start] = leb(bytes, at + 1);
    const end = start + size;
    if (id === 6 && stack === undefined) {
      let [count, p] = leb(bytes, start);
      for (; count > 0 && stack === undefined; count--) {
        const [type, mutable] = [bytes[p], bytes[p + 1]];
        const [value, next] = i32Const(bytes, p + 2);
        if (value === undefined) break;
        if (type === 0x7f && mutable === 1) stack = value;
        p = next;
      }
    }
    if (id === 11) {
      let [count, p] = leb(bytes, start);
      for (; count > 0; count--) {
        const [flags, q] = leb(bytes, p);
        if (flags === 1) {
          const [length, r] = leb(bytes, q);
          p = r + length;
          continue;
        }
        const [offset, r] = i32Const(bytes, flags === 2 ? leb(bytes, q)[1] : q);
        if (offset === undefined) break;
        data = data === undefined ? offset : Math.min(data, offset);
        const [length, s2] = leb(bytes, r);
        p = s2 + length;
      }
    }
    at = end;
  }
  return { stack, data };
}

/** Why a module's stack is not the one the backend needs, or nothing. */
export function stackProblem({ stack, data }, name = "backend module") {
  if (stack !== WASM_STACK)
    return `The ${name}'s stack is ${stack} bytes, not the ${WASM_STACK} its code was measured on (see WASM_STACK).`;
  if (data !== undefined && data < stack)
    return `The ${name}'s data starts at ${data}, inside its stack: a stack that ran over would overwrite it instead of stopping.`;
  return undefined;
}

/** The version a package is locked to in a Cargo.lock. */
export function lockedVersion(lock, name) {
  const match = new RegExp(
    `\\[\\[package\\]\\]\\s+name = "${name}"\\s+version = "([^"]+)"`
  ).exec(lock);
  if (!match) throw new Error(`${name} is not in the lock file`);
  return match[1];
}

/** The version in the output of `wasm-bindgen --version`. */
export function cliVersion(output) {
  return /wasm-bindgen (\S+)/.exec(output)?.[1];
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.error)
    throw new Error(`could not run ${command}: ${result.error.message}`);
  if (result.status !== 0)
    throw new Error(`${command} ${args.join(" ")} failed`);
}

/** The wasm-bindgen version the backend is locked to. */
export function wantedWasmBindgen() {
  return lockedVersion(
    readFileSync(join(repoRoot, "backend/Cargo.lock"), "utf8"),
    "wasm-bindgen"
  );
}

/** Rewrites a module with what WASM_OPT names, and leaves out its names. */
function optimize(module, keepNames) {
  const wasmOpt = join(repoRoot, "web/node_modules/binaryen/bin/wasm-opt");
  if (!existsSync(wasmOpt))
    throw new Error(
      "wasm-opt is needed and not installed.\nInstall it with: npm ci --prefix web"
    );
  console.log("Folding the module's duplicate code; this takes a few minutes.");
  run(
    process.execPath,
    [wasmOpt, module, ...WASM_OPT, ...(keepNames ? ["-g"] : []), "-o", module],
    repoRoot
  );
}

export function buildBackendWeb({
  fast = false,
  stackMeter = false,
  keepNames = fast,
} = {}) {
  const backend = join(repoRoot, "backend");
  const outDir = join(repoRoot, "web/backend-pkg");

  // The bindings and the command that writes them must be the same version.
  const wanted = wantedWasmBindgen();
  const probe = spawnSync("wasm-bindgen", ["--version"], { encoding: "utf8" });
  const found = probe.error ? undefined : cliVersion(probe.stdout ?? "");
  if (found !== wanted) {
    throw new Error(
      `wasm-bindgen ${wanted} is needed, ${
        found ? `${found} is installed` : "none is installed"
      }.\n` +
        `Install it with: cargo install wasm-bindgen-cli --version ${wanted} --locked`
    );
  }

  const profile = fast ? "release" : "wasm-release";
  // Built one at a time: in one build, cargo would merge the features of
  // their dependencies into both.
  MODULES.forEach(({ crate }) =>
    run(
      "cargo",
      [
        "build",
        "-p",
        crate,
        "--target",
        "wasm32-unknown-unknown",
        "--profile",
        profile,
        ...(stackMeter && crate === "dirac-host-web"
          ? ["--features", "stack-meter"]
          : []),
      ],
      backend
    )
  );

  rmSync(outDir, { recursive: true, force: true });
  MODULES.forEach(({ file, name, wasmOpt }) => {
    const wasm = join(
      backend,
      "target/wasm32-unknown-unknown",
      profile,
      `${file}.wasm`
    );
    if (!existsSync(wasm)) throw new Error(`the build left no ${wasm}`);
    // The shipped module leaves out the names of its functions: they would
    // be nearly half of it. A panic still logs its message and where in the
    // code it happened; only the stack trace shows function numbers for
    // names. wasm-opt puts functions in an order that depends on their names,
    // so it always gets them and leaves them out itself: the numbers are then
    // the same as in a build that keeps the names.
    const optimized = wasmOpt && !fast;
    const names = keepNames || optimized ? [] : ["--remove-name-section"];
    run(
      "wasm-bindgen",
      ["--target", "web", ...names, "--out-dir", outDir, wasm],
      repoRoot
    );

    if (optimized) optimize(join(outDir, `${file}_bg.wasm`), keepNames);
    if (!fast && !keepNames) {
      const problem = sizeProblem(
        statSync(join(outDir, `${file}_bg.wasm`)).size,
        SHIPPED_LIMIT,
        name
      );
      if (problem) throw new Error(problem);
    }
    const stack = stackProblem(
      stackLayout(readFileSync(join(outDir, `${file}_bg.wasm`))),
      name
    );
    if (stack) throw new Error(stack);
  });
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    if (process.argv.includes("--wasm-bindgen-version"))
      console.log(wantedWasmBindgen());
    else
      buildBackendWeb({
        fast: process.argv.includes("--fast"),
        stackMeter: process.argv.includes("--stack-meter"),
        keepNames:
          process.argv.includes("--fast") || process.argv.includes("--names"),
      });
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
