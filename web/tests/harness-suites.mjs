// Runs the harness suites that need no homeserver and no backend package,
// against one Vite dev server and one shared Playwright browser server that
// this script starts.
// CI runs it; it is also the quickest way to run them all by hand:
//
//   node tests/harness-suites.mjs [suite...]
//
// `--part 3/12`, `--repeat 10`, `--again` and `--results <folder>` are for
// several machines, runs without anyone watching and suites that fail now and
// then: `support/suiteRunner.mjs`.
//
// HARNESS_BROWSER is the browser channel for every suite (default `msedge`;
// `chrome`, or `chromium`, `firefox` and `webkit` for Playwright's own builds;
// in the last two the few steps that need Chromium's protocol are left out,
// each with a SKIP line; `slow` is Playwright's Chromium with every page twice as
// slow, `support/slowPage.mjs`). HARNESS_PORT is the dev
// server's port (default 8099). HARNESS_CONCURRENCY sets how many suites run
// concurrently (default min(4, CPUs)). HARNESS_SUITE_SECONDS is how long one
// suite may run before it is stopped and failed (default 300, in Firefox,
// WebKit and `slow` 900, or eight times what it usually takes). Exits non-zero
// when a suite fails.

import { readFile } from 'node:fs/promises';
import os from 'node:os';
import { chromium, firefox, webkit } from 'playwright-core';
import { serveHarnesses } from './support/harnessBuild.mjs';
import { readArguments, runSuites, web } from './support/suiteRunner.mjs';

/**
 * Each suite, its `*_TEST_URL`/`*_TEST_BROWSER` prefix, and the harness HTML
 * entries it loads. Heavier suites come first so concurrent workers finish
 * together instead of idling behind one straggler. Those that open many pages
 * at once (page-addresses, icon-button-names, hooks, shared-helpers) stand
 * apart from each other: together they leave the pages of the other suites no processor to
 * load with. With `build: 'development'` its pages run React's development build:
 * only there does strict mode mount everything twice. With `build: 'ownCalls'` they
 * have Dirac's own calls (`DIRAC_CALLS=own`) and not Element Call.
 */
const SUITES = {
  preferences: { prefix: 'PREFERENCES', html: ['tests/preferences.html'] },
  'preferences-account': { prefix: 'PREFERENCES_ACCOUNT', html: ['tests/preferences.html'] },
  'preferences-rooms': { prefix: 'PREFERENCES_ROOMS', html: ['tests/preferences.html'] },
  'preferences-narrow': { prefix: 'PREFERENCES_NARROW', html: ['tests/preferences.html'] },
  'preferences-kept': { prefix: 'PREFERENCES_KEPT', html: ['tests/preferences.html'] },
  'page-addresses': { prefix: 'CLIENT_PAGES', html: ['tests/client-pages.html'] },
  'space-rooms': { prefix: 'SPACE_ROOMS', html: ['tests/space-rooms.html'] },
  // Every place that asks for a square picture.
  'crop-picture': {
    prefix: 'CROP_PICTURE',
    html: ['tests/space-rooms.html', 'tests/preferences.html', 'tests/pack-management.html'],
  },
  // The box opens in the page of a space, which it shares its world with.
  'create-room': { prefix: 'CREATE_ROOM', html: ['tests/space-rooms.html'] },
  'crypto-dialogs': { prefix: 'CRYPTO_DIALOGS', html: ['tests/crypto-dialogs.html'] },
  'message-markdown': { prefix: 'WHOLE_APP', html: ['tests/whole-app.html'] },
  'slash-commands': { prefix: 'WHOLE_APP', html: ['tests/whole-app.html'] },
  // Every screen of the app in turn, on the world of the screen comparison.
  'strict-pictures': { prefix: 'APP_SCREENS', html: ['tests/app-screens.html'] },
  'strict-pictures-places': { prefix: 'APP_SCREENS', html: ['tests/app-screens.html'] },
  calls: { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'calls-kept': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'calls-ringing': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'calls-phone': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'own-calls': { prefix: 'MAIN_VIEW', html: ['tests/own-calls.html'], build: 'ownCalls' },
  'main-view-timeline': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'timeline-pages': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'timeline-rows': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'room-view': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-notify': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-phone': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-messages': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-row': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-row-parts': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-refusals': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-polls': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-media': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-sound': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-viewer': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-previews': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-pdf': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-rooms': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-lists': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-list-rows': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-rail': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-switch': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-width': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-edits': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-header': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'jump-to-time': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'join-page': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'add-existing': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-search': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-results': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-mentions': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-pins': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-dialogs': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'frame-width': {
    prefix: 'MAIN_VIEW',
    html: ['tests/main-view.html', 'tests/shell.html', 'tests/preferences.html'],
  },
  'menus-fit': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'text-size': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-members': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'notification-tap': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-replaced': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-names': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'notifications-page': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'invites-page': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'profile-card': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'moving-banner': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'new-chat': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'start-page': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'main-view-threads': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'shell-notices': { prefix: 'MAIN_VIEW', html: ['tests/shell.html'] },
  'shell-addresses': { prefix: 'MAIN_VIEW', html: ['tests/shell.html'] },
  'shell-accounts': { prefix: 'MAIN_VIEW', html: ['tests/shell.html'] },
  start: { prefix: 'MAIN_VIEW', html: ['tests/shell.html'] },
  // Builds the worker it looks at, and serves it on a page of its own.
  'service-worker': { prefix: 'MAIN_VIEW', html: [] },
  'composer-box': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'composer-drafts': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'composer-files': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'composer-looks': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'composer-sends': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'settings-ways': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'settings-layout': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'icon-button-names': {
    prefix: 'ICON_NAMES',
    html: [
      'tests/mobile-surfaces.html',
      'tests/call-share.html',
      'tests/copy-chat-log.html',
      'tests/message-edit.html',
      'tests/pack-media.html',
      'tests/pack-management.html',
      'tests/crypto-dialogs.html',
      'tests/recent-mentions.html',
      'tests/login-switch.html',
      'tests/sign-out.html',
      'tests/room-dialogs.html',
      'tests/preferences.html',
      'tests/main-view.html',
      'tests/client-pages.html',
      'tests/qr-sign-in.html',
      'tests/top-banner.html',
    ],
  },
  'device-settings': { prefix: 'DEVICE_SETTINGS', html: ['tests/device-settings.html'] },
  'mobile-surfaces': { prefix: 'MOBILE_SURFACES', html: ['tests/mobile-surfaces.html'] },
  'explore-rooms': { prefix: 'EXPLORE_ROOMS', html: ['tests/explore-rooms.html'] },
  'search-filters': { prefix: 'WHOLE_APP', html: ['tests/whole-app.html'] },
  'search-pick': { prefix: 'WHOLE_APP', html: ['tests/whole-app.html'] },
  'settings-questions': { prefix: 'SETTINGS_VALUES', html: ['tests/settings-values.html'] },
  'pack-media': { prefix: 'PACK', html: ['tests/pack-media.html'] },
  'call-layers': { prefix: 'CLIENT_PAGES', html: ['tests/client-pages.html'] },
  hooks: { prefix: 'HOOKS', html: ['tests/hooks.html'], build: 'development' },
  'dialog-letters': { prefix: 'DIALOG_LETTERS', html: ['tests/dialog-letters.html'] },
  // Strict mode mounts twice in React's development build alone.
  'timeline-paging': {
    prefix: 'TIMELINE_PAGING',
    html: ['tests/timeline-paging.html'],
    build: 'development',
  },
  'near-viewport': { prefix: 'NEAR_VIEWPORT', html: ['tests/near-viewport.html'] },
  'preview-strip': { prefix: 'PREVIEW_STRIP', html: ['tests/preview-strip.html'] },
  'inline-preview': { prefix: 'INLINE_PREVIEW', html: ['tests/inline-preview.html'] },
  'settings-navigation': {
    prefix: 'SETTINGS_NAV',
    html: ['tests/settings-navigation.html'],
  },
  'editor-completions': { prefix: 'TEXT_EDITOR', html: ['tests/text-editor.html'] },
  'editor-keys': { prefix: 'TEXT_EDITOR', html: ['tests/text-editor.html'] },
  'editor-looks': { prefix: 'TEXT_EDITOR', html: ['tests/text-editor.html'] },
  'editor-toolbar': { prefix: 'TEXT_EDITOR', html: ['tests/text-editor.html'] },
  'emoji-board': { prefix: 'EMOJI_BOARD', html: ['tests/emoji-board.html'] },
  'main-view-find': { prefix: 'MAIN_VIEW', html: ['tests/main-view.html'] },
  'emoji-board-looks': { prefix: 'EMOJI_BOARD', html: ['tests/emoji-board.html'] },
  'quick-switcher': { prefix: 'QUICK_SWITCHER', html: ['tests/quick-switcher.html'] },
  editor: { prefix: 'EDITOR', html: ['tests/editor.html'] },
  'editor-caret': { prefix: 'EDITOR', html: ['tests/editor.html'] },
  'shared-helpers': { prefix: 'SHARED_HELPERS', html: ['tests/shared-helpers.html'] },
  'received-pictures': { prefix: 'RECEIVED_PICTURES', html: ['tests/received-pictures.html'] },
  'message-edit': { prefix: 'EDITOR', html: ['tests/message-edit.html'] },
  'pack-changes': { prefix: 'PACK', html: ['tests/pack-management.html'] },
  'pack-management': { prefix: 'PACK', html: ['tests/pack-management.html'] },
  'phone-pages': { prefix: 'CRYPTO_DIALOGS', html: ['tests/crypto-dialogs.html'] },
  'sign-in-request': { prefix: 'CRYPTO_DIALOGS', html: ['tests/crypto-dialogs.html'] },
  'qr-sign-in-steps': { prefix: 'QR_STEPS', html: ['tests/qr-sign-in.html'] },
  'animation-review': { prefix: 'PACK', html: ['tests/pack-media.html'] },
  'own-pack': { prefix: 'OWN_PACK', html: ['tests/own-pack.html'] },
  'emoji-preview': { prefix: 'EMOJI_PREVIEW', html: ['tests/emoji-preview.html'] },
  'sign-out': { prefix: 'SIGN_OUT', html: ['tests/sign-out.html'] },
  'recent-mentions': { prefix: 'MENTIONS', html: ['tests/recent-mentions.html'] },
  'indexed-mentions': { prefix: 'MENTIONS', html: ['tests/recent-mentions.html'] },
  'mentions-blocking': { prefix: 'MENTIONS', html: ['tests/recent-mentions.html'] },
  'room-display-name': { prefix: 'MENTIONS', html: ['tests/recent-mentions.html'] },
  'card-parts': { prefix: 'CARD_PARTS', html: ['tests/card-parts.html'] },
  'page-parts': { prefix: 'PAGE_PARTS', html: ['tests/page-parts.html'] },
  'top-banner': { prefix: 'TOP_BANNER', html: ['tests/top-banner.html'] },
  'app-questions': { prefix: 'APP_QUESTIONS', html: ['tests/app-questions.html'] },
  'notification-highlights': {
    prefix: 'NOTIFICATION',
    html: ['tests/notification-highlights.html'],
  },
  'sticker-animation': { prefix: 'PACK', html: ['tests/pack-media.html'] },
  'code-blocks': { prefix: 'CODE_BLOCKS', html: ['tests/code-blocks.html'] },
  'timeline-touch': { prefix: 'TOUCH', html: ['tests/timeline-touch.html'] },
  'client-layout': { prefix: 'CLIENT_LAYOUT', html: ['tests/client-layout.html'] },
  'error-boundaries': { prefix: 'ERROR_BOUNDARY', html: ['tests/error-boundaries.html'] },
  'lazy-frames': { prefix: 'LAZY_FRAMES', html: ['tests/lazy-frames.html'] },
  licenses: { prefix: 'LICENSES', html: ['tests/licenses.html'] },
  'uia-fallback': {
    prefix: 'UIA',
    html: ['tests/uia-fallback.html', 'tests/uia-fallback-page.html'],
  },
  'call-held': { prefix: 'CALL_HELD', html: ['tests/call-share.html'] },
  'call-share': { prefix: 'CALL_SHARE', html: ['tests/call-share.html'] },
  'emoji-usage': { prefix: 'EMOJI', html: ['tests/emoji-usage.html'] },
  'linked-picture': { prefix: 'LINKED_PICTURE', html: ['tests/linked-picture.html'] },
  'login-switch': { prefix: 'LOGIN', html: ['tests/login-switch.html'] },
  'sign-in': { prefix: 'SIGN_IN', html: ['tests/sign-in.html'] },
  'sign-up': { prefix: 'SIGN_IN', html: ['tests/sign-in.html'] },
  'sign-in-accounts': { prefix: 'SIGN_IN', html: ['tests/sign-in.html'] },
  'message-html': { prefix: 'WHOLE_APP', html: ['tests/whole-app.html'] },
  'message-text': { prefix: 'WHOLE_APP', html: ['tests/whole-app.html'] },
  'copy-chat-log': { prefix: 'COPY_LOG', html: ['tests/copy-chat-log.html'] },
  'shared-state': { prefix: 'SHARED_STATE', html: ['tests/shared-state.html'] },
  'room-menus': { prefix: 'ROOM_OPTIONS', html: ['tests/room-options.html'] },
};

/**
 * Suites that fail until a change outside them lands, with what they wait
 * for. They run only when named; remove a line when its change is in.
 */
const WAITING = {};

const port = Number(process.env.HARNESS_PORT ?? 8099);
const named = process.env.HARNESS_BROWSER ?? 'msedge';
const browser = named === 'slow' ? 'chromium' : named;
const { [/^(firefox|webkit)$/.test(browser) ? browser : 'chromium']: usual } = JSON.parse(
  await readFile(new URL('harness-times.json', import.meta.url), 'utf8')
);
/**
 * How long one suite may run before it is stopped and counted as failed: also a
 * long one on a machine under load, where it takes several times as long.
 */
const deadlineOf = (name) =>
  Number(
    process.env.HARNESS_SUITE_SECONDS ??
      Math.max(/^(firefox|webkit|slow)$/.test(named) ? 900 : 300, 8 * (usual[name] ?? 0))
  );

const engines = { chromium, firefox, webkit };
const launchSharedBrowser = async () => {
  const engine = engines[browser] ?? chromium;
  const isChromium = engine === chromium;
  const launchOpts = {
    headless: true,
    ...(engines[browser] ? {} : { channel: browser }),
    ...(isChromium
      ? {
          args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
        }
      : {}),
  };
  return engine.launchServer(launchOpts);
};

/** The pages of the given suites that want this build: `development`, `ownCalls` or neither. */
const pagesOf = (suites, build) => [
  ...new Set(
    suites.filter((name) => SUITES[name].build === build).flatMap((name) => SUITES[name].html)
  ),
];

const args = readArguments(Object.keys(SUITES));
const suites =
  args.asked.length > 0
    ? args.asked
    : Object.keys(SUITES).filter((name) => !Object.hasOwn(WAITING, name));
const skipped = Object.entries(WAITING).filter(([name]) => !suites.includes(name));
for (const [name, reason] of skipped) {
  console.log(`Skipping ${name} until ${reason} lands.`);
}

await runSuites(args, {
  kind: 'harness',
  suites,
  browser: named,
  concurrency: Math.max(
    1,
    Number(process.env.HARNESS_CONCURRENCY ?? Math.min(4, os.availableParallelism()))
  ),
  times: 'harness-times.json',
  secondsUntilStopped: deadlineOf,
  start: async (planned) => {
    const [server, shared] = await Promise.all([
      serveHarnesses(
        web,
        pagesOf(planned, undefined),
        port,
        pagesOf(planned, 'development'),
        pagesOf(planned, 'ownCalls')
      ),
      launchSharedBrowser(),
    ]);
    let browserServer = shared;
    return {
      env: async (name) => ({
        [`${SUITES[name].prefix}_TEST_URL`]: `http://127.0.0.1:${port}`,
        [`${SUITES[name].prefix}_TEST_BROWSER`]: browser,
        HARNESS_BROWSER_WS: browserServer.wsEndpoint(),
        ...(named === 'slow' && { HARNESS_SLOWER: '2' }),
      }),
      // The first browser may be what failed them.
      renew: async () => {
        await browserServer.close();
        browserServer = await launchSharedBrowser();
      },
      close: async () => {
        await browserServer.close();
        await server.close();
      },
    };
  },
  note:
    skipped.length > 0
      ? `; waiting: ${skipped.map(([name, reason]) => `${name} (for ${reason})`).join(', ')}`
      : '',
});
