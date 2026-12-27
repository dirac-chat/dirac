import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callsOf } from './calls-build.mjs';

// A change to WebRTC's Java class PeerConnection, as the app is built, in
// builds with Dirac's own calls only. LiveKit's Android SDK 2.32.0 can call a
// peer connection it has just disposed when a connection is lost while it is
// being set up, which ends the app:
// https://github.com/livekit/client-sdk-android/issues/1090
//
// TAKE THIS OUT once LiveKit has released its own fix, which is
// https://github.com/livekit/client-sdk-android/pull/1091: this file and its
// test, scripts/android-own-calls/, its call in prepare-android.mjs, and
// GUARD in calls-build.mjs. Another version of either library fails
// the build until that is decided; web/tests/own-call/steady.mjs (CASES=lost)
// shows whether the app still needs it.

const sources = fileURLToPath(new URL('./android-own-calls/', import.meta.url));
const files = ['GuardDisposedPeer.kt', 'CheckPinnedLibraries.kt'];

/** The libraries the change was written for and tested with: file name and SHA-256. */
export const PINNED = {
  'android-prefixed-150.7871.10.aar': '7f397209478d71e922b8d7458449899bf1e205ac11dead655d5807468878cd55',
  'livekit-android-2.32.0.aar': '716cc74675800ed288a12a52e456c0773e8676a4c44cb56bd2aef29ccc178a76',
};

const start = '// Dirac own calls';
const end = '// End Dirac own calls';
const gradle = `${start} (scripts/prepare-android-own-calls.mjs)
androidComponents {
    onVariants { variant ->
        variant.instrumentation.transformClassesWith(
            chat.dirac.calls.GuardDisposedPeer::class.java,
            com.android.build.api.instrumentation.InstrumentationScope.ALL,
        ) {}
        variant.instrumentation.setAsmFramesComputationMode(
            com.android.build.api.instrumentation.FramesComputationMode.COMPUTE_FRAMES_FOR_INSTRUMENTED_METHODS,
        )
        val name = variant.name.replaceFirstChar { it.uppercase() }
        val check = tasks.register<chat.dirac.calls.CheckPinnedLibraries>("check\${name}CallLibraries") {
            libraries.from(
                variant.runtimeConfiguration.incoming.artifactView {
                    attributes { attribute(Attribute.of("artifactType", String::class.java), "aar") }
                    componentFilter {
                        it is org.gradle.api.artifacts.component.ModuleComponentIdentifier &&
                            it.module in listOf("android-prefixed", "livekit-android")
                    }
                }.files,
            )
            pinned.set(mapOf(
${Object.entries(PINNED).map(([file, hash]) => `                "${file}" to "${hash}",`).join('\n')}
            ))
        }
        tasks.matching { it.name == "pre\${name}Build" }.configureEach { dependsOn(check) }
    }
}
${end}
`;

/** Adds the change to the generated project of a build with Dirac's own calls, and takes it out of any other. */
export function prepareAndroidOwnCalls(genDir, calls = callsOf(process.env)) {
  const build = join(genDir, 'app/build.gradle.kts');
  const before = readFileSync(build, 'utf8');
  const from = before.indexOf(start);
  const to = before.indexOf(end);
  const rest = from < 0 ? before : `${before.slice(0, from)}${before.slice(to + end.length)}`;
  const own = calls === 'own';
  const after = own || from >= 0 ? `${rest.trimEnd()}\n${own ? gradle : ''}` : before;
  if (after !== before) writeFileSync(build, after);

  const target = join(genDir, 'buildSrc/src/main/java/chat/dirac/calls');
  rmSync(target, { recursive: true, force: true });
  if (!own) return;
  mkdirSync(target, { recursive: true });
  files.forEach((file) => copyFileSync(join(sources, file), join(target, file)));
}
