// Which calls a build has: Element Call's (`element`), or Dirac's own (`own`,
// Android and iOS, in test builds). Never both, and never neither. The variable
// DIRAC_CALLS says it to every part of a build:
//
// - the web client (web/callsOf.mjs, web/vite.config.js) leaves Element Call out of `own`;
// - the app's crate (src-tauri/build.rs) refuses a build whose Cargo feature
//   `own-calls` says otherwise;
// - the finished app is opened and checked (check-android-apk.mjs, check-ios-app.mjs).

export { callsOf } from '../web/callsOf.mjs';

/** What a release has. Changed only when Dirac's own calls replace Element Call's. */
export const RELEASED_CALLS = 'element';

/** Element Call's files are part of the page, whose files' names the app's library holds as text. */
const ELEMENT_CALL = Buffer.from('/public/element-call/assets/');
const APP_LIBRARY = /(?:^|\/)lib\/([^/]+)\/libdirac_lib\.so$/;
/** What prepare-android-own-calls.mjs puts into WebRTC's PeerConnection. */
const GUARD = Buffer.from('PeerConnection was disposed');
const DEX = /(?:^|\/)classes\d*\.dex$/;
const MEDIA_LIBRARY = /(?:^|\/)lib\/([^/]+)\/liblkjingle_peerconnection_so\.so$/;

/**
 * What is wrong with the calls of an Android app that was to have `wanted`,
 * or undefined. The app is given by its files' `names` and what `read` makes
 * of one. Each processor architecture has libraries of its own, so each is
 * looked at.
 */
export function callsProblem({ names, read }, wanted) {
  const media = new Set(names.flatMap((name) => MEDIA_LIBRARY.exec(name)?.[1] ?? []));
  const apps = names.filter((name) => APP_LIBRARY.test(name));
  if (apps.length === 0) return "it has no library of Dirac's";
  for (const name of apps) {
    const [, architecture] = APP_LIBRARY.exec(name);
    const has = [
      read(name).includes(ELEMENT_CALL) && 'element',
      media.has(architecture) && 'own',
    ].filter(Boolean);
    if (has.length !== 1) {
      return `for ${architecture} it has ${
        has.length === 0 ? 'no calls' : "both Element Call's and its own calls"
      }`;
    }
    if (has[0] !== wanted) {
      return `for ${architecture} it has the calls "${has[0]}", not "${wanted}"`;
    }
  }
  if (wanted === 'own' && !names.some((name) => DEX.test(name) && read(name).includes(GUARD))) {
    return "WebRTC's PeerConnection lacks its guard (prepare-android-own-calls.mjs)";
  }
  return undefined;
}

/**
 * What `OwnCall.swift` can write in the log. The name of its class is no sign: the app's library
 * has that too, to look for it, and a release has no symbols.
 */
export const IOS_CALLS = Buffer.from('what the backend tells of ');
/** What the app loads as it starts, and without which it does not. */
const IOS_FRAMEWORKS = ['LiveKitWebRTC', 'RustLiveKitFFI'];

/**
 * The same of an iOS app: of its `program`, and whether it `has` a file. The
 * page is in the program there, under its files' names too.
 */
export function iosCallsProblem({ program, has }, wanted) {
  const media = IOS_FRAMEWORKS.filter((name) => has(`Frameworks/${name}.framework/${name}`));
  const found = [
    program.includes(ELEMENT_CALL) && 'element',
    (program.includes(IOS_CALLS) || media.length > 0) && 'own',
  ].filter(Boolean);
  if (found.length !== 1) return found.length === 0 ? 'it has no calls' : 'it has both calls';
  if (found[0] !== wanted) return `it has the calls "${found[0]}", not "${wanted}"`;
  if (wanted === 'own' && !program.includes(IOS_CALLS)) return 'it lacks the Swift part';
  const missing = wanted === 'own' ? IOS_FRAMEWORKS.filter((name) => !media.includes(name)) : [];
  return missing.length > 0 ? `it lacks ${missing.join(' and ')}` : undefined;
}
