import { useSyncExternalStore } from 'react';
import { BUILD } from '../../backend/workerControl';
import { WEB_UPDATE_CHANNEL, type WebUpdateMessage } from './webUpdateChannel';

type WebBuild = {
  builtAt: number;
  commit: string;
  version: string;
  protocol: number;
  retained: number[];
};

export type UpdateAvailable = {
  /** The version deployed on this site, if we know of a different build. */
  version: string | null;
  /** When that build was made (milliseconds since the epoch, UTC), if known. */
  builtAt: number | null;
  /** Whether the site still serves the loaded build's assets, if we could check. */
  assetsAvailable: boolean | null;
  /** An asset failed to load, or the backend has already switched builds. */
  reloadRequired: boolean;
};

const validBuildId = (id: unknown): id is number =>
  typeof id === 'number' && Number.isSafeInteger(id) && id > 0;

export function parseWebBuild(value: unknown): WebBuild | undefined {
  const build = value as Partial<WebBuild> | null;
  if (
    !validBuildId(build?.builtAt) ||
    typeof build.commit !== 'string' ||
    !/^[a-f0-9]{40}$/.test(build.commit) ||
    typeof build.version !== 'string' ||
    build.version.length === 0 ||
    !validBuildId(build.protocol) ||
    !Array.isArray(build.retained) ||
    !build.retained.every(validBuildId)
  ) {
    return undefined;
  }
  return build as WebBuild;
}

/** Tabs learn about the same deployment, then check whether it serves their own build. */
export function createWebUpdateMonitor(
  localBuild: number,
  read: () => Promise<WebBuild | undefined>,
  send: (message: WebUpdateMessage) => void
) {
  const listeners = new Set<() => void>();
  let snapshot: UpdateAvailable | null = null;
  let latest: WebBuild | undefined;
  let needsReload = false;
  let pending: Promise<void> | undefined;

  const publish = () => {
    const deployed = latest?.builtAt === localBuild ? undefined : latest;
    const next =
      deployed || needsReload
        ? {
            version: deployed?.version ?? null,
            builtAt: deployed?.builtAt ?? null,
            assetsAvailable: latest
              ? latest.builtAt === localBuild || latest.retained.includes(localBuild)
              : null,
            reloadRequired: needsReload,
          }
        : null;
    if (
      snapshot?.version === next?.version &&
      snapshot?.builtAt === next?.builtAt &&
      snapshot?.assetsAvailable === next?.assetsAvailable &&
      snapshot?.reloadRequired === next?.reloadRequired
    ) {
      return;
    }
    snapshot = next;
    listeners.forEach((listener) => listener());
  };

  const check = () => {
    pending ??= Promise.resolve()
      .then(read)
      .then((build) => {
        if (!build) return;
        const prior = latest?.builtAt ?? localBuild;
        latest = build;
        publish();
        if (prior !== build.builtAt) send({ type: 'deployed', build: build.builtAt });
      })
      // A network failure cannot undo an update or a failed load we already saw.
      .catch(() => undefined)
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };

  const requireReload = () => {
    if (!needsReload) {
      needsReload = true;
      publish();
      send({ type: 'reload', build: localBuild });
    }
    return check();
  };

  return {
    getSnapshot: () => snapshot,
    /** The build the site serves, once a check has read it. */
    latestBuild: () => latest?.builtAt,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    check,
    requireReload,
    receive(message: unknown) {
      const data = message as Partial<WebUpdateMessage> | null;
      if (!validBuildId(data?.build)) return undefined;
      if (data.type === 'deployed' && data.build !== (latest?.builtAt ?? localBuild)) {
        // A request sent before the signal may still have the previous build.
        if (pending) {
          return pending.then(() => (data.build === latest?.builtAt ? undefined : check()));
        }
        return check();
      }
      if (data.type !== 'reload') return undefined;
      if (data.build === localBuild) {
        needsReload = true;
        publish();
      }
      return check();
    },
  };
}

let endpoint: URL | undefined;
let channel: BroadcastChannel | undefined;
const monitor = createWebUpdateMonitor(
  BUILD,
  async () => {
    if (!endpoint) return undefined;
    const response = await fetch(endpoint, {
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) {
      return undefined;
    }
    return parseWebBuild(await response.json());
  },
  (message) => channel?.postMessage(message)
);

/** The browser's shared update state. Native builds have their own updater. */
export const useWebUpdateAvailable = () =>
  useSyncExternalStore(monitor.subscribe, monitor.getSnapshot);

/**
 * How a tab reloads into the update, when its user asks and when another tab
 * does; the app sets ways that keep the drafts, and for another tab a call
 * (`updateCarry`), kept apart so that this module stays light to load.
 */
let reloadTab: () => void = () => window.location.reload();
let followTab: () => void = reloadTab;
export const setUpdateReload = (reload: () => void, follow: () => void) => {
  reloadTab = reload;
  followTab = follow;
};

/** Another tab took the update: this one follows, unless it is already there. */
export const takeUpdate = (build: unknown) => {
  if (validBuildId(build) && build !== BUILD) followTab();
};

/**
 * The user asked for the new version: every other tab on an older build is
 * told to reload too, then this one reloads, keeping what the user had open.
 */
export function reloadIntoUpdate() {
  const build = monitor.latestBuild();
  if (build && channel) {
    const message: WebUpdateMessage = { type: 'update-now', build };
    channel.postMessage(message);
  }
  reloadTab();
}

/**
 * Asks the tabs of other builds to reload into the build this tab runs,
 * each keeping what it had open (`carryOverAndReload`): from a tab that
 * waits for an older version in another tab to let the backend go.
 */
export function askOtherTabsToUpdate() {
  if (!BUILD || typeof BroadcastChannel === 'undefined') return;
  const message: WebUpdateMessage = { type: 'update-now', build: BUILD };
  if (channel) {
    channel.postMessage(message);
    return;
  }
  const once = new BroadcastChannel(WEB_UPDATE_CHANNEL);
  once.postMessage(message);
  once.close();
}

/**
 * Whether this tab's backend is out of reach: a newer build took it over
 * and the tab could not move to it (`BackendClient.freeze`).
 */
let backendGone = false;
const backendGoneListeners = new Set<() => void>();
export const useBackendGone = () =>
  useSyncExternalStore(
    (listener) => {
      backendGoneListeners.add(listener);
      return () => backendGoneListeners.delete(listener);
    },
    () => backendGone
  );

/** Records a failed code load or the existing backend handoff to a newer build. */
export const noteWebReloadRequired = () => {
  if (endpoint) monitor.requireReload();
};

/** Records that the backend went to a newer build this tab cannot use. */
export const noteBackendGone = () => {
  if (!backendGone) {
    backendGone = true;
    backendGoneListeners.forEach((listener) => listener());
  }
  noteWebReloadRequired();
};

export function startWebUpdateChecks() {
  if (!import.meta.env.PROD || !BUILD || endpoint) return;

  const root = new URL(import.meta.env.BASE_URL, window.location.origin);
  endpoint = new URL('web-build.json', root);
  if (typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel(WEB_UPDATE_CHANNEL);
    channel.onmessage = ({ data }) => {
      const message = data as Partial<WebUpdateMessage> | null;
      if (message?.type === 'update-now') {
        takeUpdate(message.build);
        return;
      }
      monitor.receive(data);
    };
  }
  window.addEventListener('focus', monitor.check);
  window.addEventListener('pageshow', monitor.check);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) monitor.check();
  });
  setInterval(() => {
    if (!document.hidden) monitor.check();
  }, 5 * 60 * 1000);

  // Let Vite reject the load as usual so the view's error boundary still handles it.
  window.addEventListener('vite:preloadError', noteWebReloadRequired);
  window.addEventListener(
    'error',
    ({ target }) => {
      let address;
      if (target instanceof HTMLScriptElement) address = target.src;
      else if (target instanceof HTMLLinkElement) address = target.href;
      if (!address) return;
      const url = new URL(address);
      if (url.origin === root.origin && url.pathname.startsWith(`${root.pathname}assets/`)) {
        noteWebReloadRequired();
      }
    },
    true
  );
  monitor.check();
}
