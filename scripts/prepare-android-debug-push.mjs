import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const sources = fileURLToPath(new URL('./android-push/', import.meta.url));

// The receiver that hands the app a push from `adb shell`, in debug builds. A
// build for the test rig, made with the flag that opens its webview to the
// tests (`DIRAC_WEBVIEW_INSPECTION`, which no CI build may set), has it in its
// release build too, where the app's push code is (Firebase configured).
export function prepareAndroidDebugPush(
  genDir,
  firebaseEnabled,
  forTests = process.env.DIRAC_WEBVIEW_INSPECTION === '1',
) {
  addReceiver(join(genDir, 'app/src/debug'));

  // The main source set already contains the payload when Firebase is enabled.
  const payload = join(genDir, 'app/src/debug/java/chat/dirac/DiracPushPayload.kt');
  if (firebaseEnabled) rmSync(payload, { force: true });
  else copyFileSync(join(sources, 'DiracPushPayload.kt'), payload);

  // Nothing else writes a release source set.
  const release = join(genDir, 'app/src/release');
  rmSync(release, { recursive: true, force: true });
  if (forTests && firebaseEnabled) addReceiver(release);
}

function addReceiver(sourceSet) {
  const java = join(sourceSet, 'java/chat/dirac');
  mkdirSync(java, { recursive: true });

  const manifest = join(sourceSet, 'AndroidManifest.xml');
  const overlay = join(sources, 'debug-manifest.xml');
  if (existsSync(manifest)) {
    const xml = readFileSync(manifest, 'utf8');
    if (!xml.includes('android:name="chat.dirac.DiracDebugPushReceiver"')) {
      const receiver = readFileSync(overlay, 'utf8').match(/        <receiver[\s\S]*?\/>/)[0];
      const patched = xml.includes('</application>')
        ? xml.replace('</application>', `    ${receiver.trimStart()}\n    </application>`)
        : xml.replace('</manifest>', `    <application>\n${receiver}\n    </application>\n</manifest>`);
      if (patched === xml) throw new Error(`Cannot configure the debug push receiver in ${manifest}`);
      writeFileSync(manifest, patched);
    }
  } else {
    copyFileSync(overlay, manifest);
  }
  copyFileSync(join(sources, 'DiracDebugPushReceiver.kt'), join(java, 'DiracDebugPushReceiver.kt'));
}
