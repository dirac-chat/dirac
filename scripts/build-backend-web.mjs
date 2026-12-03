#!/usr/bin/env node
// Builds the backend for the web client: `backend/host-web` compiled to
// WebAssembly, with its JavaScript bindings, into `web/backend-pkg`, and
// beside it `backend/index-web`, the search index, which runs in a worker of
// its own. The web client does not build or run without them.
//
// The search index's module holds SQLite, compiled from C: the build needs
// clang, with its WebAssembly target (any clang from a distribution has it).
//
//   node scripts/build-backend-web.mjs [--fast]
//   node scripts/build-backend-web.mjs --wasm-bindgen-version
//
// --fast  skips link-time optimization. The module is several times larger
//         and somewhat slower, and builds in a fraction of the time. It keeps
//         the function names a browser shows in stack traces and profiles,
//         which the shipped build leaves out. For development only.
// --wasm-bindgen-version
//         prints the wasm-bindgen version the build needs, and builds nothing.
//
// Needs the Rust toolchain named in backend/rust-toolchain.toml (rustup
// installs it on first use) and the wasm-bindgen command in the version the
// backend is locked to; the script says how to install it when it is missing.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FILE_LIMIT, MiB } from "./check-web-dist.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The most the shipped module may weigh: what any file of the web client's
 * deployment may (see check-web-dist.mjs). Checked here as well, so a module
 * that grows stops its own build.
 */
export const SHIPPED_LIMIT = FILE_LIMIT;

/** The crates built, each with the module wasm-bindgen writes for it. */
export const MODULES = [
  { crate: "dirac-host-web", file: "dirac_host_web", name: "backend module" },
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

export function buildBackendWeb({ fast = false } = {}) {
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
      ],
      backend
    )
  );

  rmSync(outDir, { recursive: true, force: true });
  MODULES.forEach(({ file, name }) => {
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
    // names.
    const names = fast ? [] : ["--remove-name-section"];
    run(
      "wasm-bindgen",
      ["--target", "web", ...names, "--out-dir", outDir, wasm],
      repoRoot
    );

    if (!fast) {
      const problem = sizeProblem(
        statSync(join(outDir, `${file}_bg.wasm`)).size,
        SHIPPED_LIMIT,
        name
      );
      if (problem) throw new Error(problem);
    }
  });
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    if (process.argv.includes("--wasm-bindgen-version"))
      console.log(wantedWasmBindgen());
    else buildBackendWeb({ fast: process.argv.includes("--fast") });
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
