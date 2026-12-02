# tauri-plugin-connectivity

First-party plugin (written for dirac, not vendored from upstream). It answers
one question — **is the network the device is currently using a metered one?** —
and pushes an event whenever that answer changes.

It backs the "Wi-Fi only" choice for loading media automatically, which only
the Android app offers (`web/src/app/utils/connectivity.ts` is the bridge). The
plugin deliberately knows nothing about that setting.

## Surface

| identifier | direction | payload |
| --- | --- | --- |
| `plugin:connectivity\|is_metered` (command) | JS → native | → `{ metered: boolean }` |
| `metered-changed` (plugin event) | native → JS | `{ metered: boolean }` |

On the JS side:

```ts
import { addPluginListener, invoke } from '@tauri-apps/api/core';

const { metered } = await invoke<{ metered: boolean }>('plugin:connectivity|is_metered');
const listener = await addPluginListener('connectivity', 'metered-changed', (e) => …);
```

`addPluginListener` internally calls `plugin:connectivity|registerListener`, so
that command is declared in `build.rs`/`permissions` even though we implement no
Rust handler for it (Tauri handles it).

## Platforms

- **Android** — the real implementation. `ConnectivityManager` +
  `registerDefaultNetworkCallback`.
- **Desktop** — a stub: `is_metered` always resolves `{ metered: false }`
  (unmetered) and no events are ever emitted. In practice dirac only registers
  the plugin on Android (see `src-tauri/src/lib.rs`), so the stub exists mainly
  so this crate keeps building for a desktop target.

## Metered semantics

"Metered" is derived from `NET_CAPABILITY_NOT_METERED` on
`ConnectivityManager.activeNetwork`, falling back to `isActiveNetworkMetered()`
when capabilities aren't available. **With no network at all, the state is
reported as metered** — that is what `isActiveNetworkMetered()` does too, and it
is the conservative answer for a "only do this on unmetered" feature.

There is exactly one place that computes the value (`currentMetered()`), and the
network callbacks are only triggers to re-run it — they never supply the value
themselves. On API 29–30 `registerDefaultNetworkCallback` follows the *system*
default network rather than the per-UID one, so under a VPN the capabilities
handed to `onCapabilitiesChanged` can describe a different network than
`activeNetwork`. Deriving the event payload from them would let the event
contradict the `is_metered` command.

## Permissions

`ACCESS_NETWORK_STATE` reaches the app through
`scripts/prepare-android.mjs`, which injects it into the generated app
manifest. **That is the load-bearing path** — `src-tauri/gen/android` is
gitignored and regenerated, so that script is the durable home for app-manifest
patches, and the merged-manifest blame report attributes the permission to it.

The plugin's own `android/src/main/AndroidManifest.xml` also declares the
permission, but that contribution is redundant and invisible in the blame
report, so it is best-effort only: it documents the module's requirement for
anyone consuming the plugin outside this app and must not be relied on here.
