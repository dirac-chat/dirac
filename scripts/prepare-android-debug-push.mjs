import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const sources = fileURLToPath(new URL('./android-push/', import.meta.url));

export function prepareAndroidDebugPush(genDir, firebaseEnabled) {
  const debug = join(genDir, 'app/src/debug');
  const java = join(debug, 'java/chat/dirac');
  mkdirSync(java, { recursive: true });

  const manifest = join(debug, 'AndroidManifest.xml');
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

  // The main source set already contains the payload when Firebase is enabled.
  const payload = join(java, 'DiracPushPayload.kt');
  if (firebaseEnabled) rmSync(payload, { force: true });
  else copyFileSync(join(sources, 'DiracPushPayload.kt'), payload);
}
