// What the apps ship that no package manager knows of, for scripts/licenses.mjs:
// fonts, sounds, code taken over, and libraries that come inside a package
// without being named by it. `texts` are web addresses of the license and
// notice texts, at a fixed version, or the text itself. `files` are the files
// of the repository a part is; scripts/licenses.test.mjs fails when a font,
// sound or picture of the web client is neither here nor in `OWN_FILES`.

const spdx = (id) =>
  `https://raw.githubusercontent.com/spdx/license-list-data/v3.27.0/text/${id}.txt`;

const raw = (repository, revision, path) =>
  `https://raw.githubusercontent.com/${repository}/${revision}/${path}`;

/** The full text of a license that names no copyright holder, by its SPDX identifier. */
export const STANDARD_TEXTS = Object.fromEntries(
  [
    'AGPL-3.0-or-later',
    'Apache-2.0',
    'BSL-1.0',
    'CC-BY-4.0',
    'CC0-1.0',
    'GPL-2.0-or-later',
    'GPL-3.0-or-later',
    'LGPL-2.1-or-later',
    'LGPL-3.0-or-later',
    'MPL-2.0',
    'Unlicense',
  ].map((id) => [id, spdx(id)])
);

/**
 * LiveKit's Swift package and what it brings, for Dirac's own calls on iOS, at
 * the versions that scripts/prepare-ios.mjs and Package.resolved name; the
 * tests say when one of them is another. `rust` is what its Rust library is
 * built from: the commit behind that version, and the features of the platform
 * `swift` in its Cargo.toml.
 */
export const LIVEKIT_SWIFT = {
  version: '2.21.0',
  revision: 'd7fa66c27009e15b04ccec7807fbd928a2e473ff',
  webrtc: { version: '150.7871.10', revision: '0aeab84526aa1ab982ecf67378a3b4ef967b8fbe' },
  ffi: { version: '0.13.4', revision: 'e26f5ea129b7dd6f63e6887e845494a24cb1cd32' },
  rust: {
    url: 'https://github.com/livekit/rust-sdks',
    revision: '88705b15086ecbe2c26ee91ede6203f974a0fc62',
    package: 'livekit-ffi',
    features: ['core-modules'],
  },
};
const inLiveKit = (path) => raw('livekit/client-sdk-swift', LIVEKIT_SWIFT.revision, path);
const inWebRtc = (path) =>
  raw('webrtc-sdk/webrtc', '02b23792db1a0b33902ef2a9fa6707c9b01e5966', path);
const inChromium = (path) => raw('chromium/chromium', '150.0.7871.10', `third_party/${path}`);

/** The libraries that are compiled into WebRTC, at the versions its DEPS file names. */
const inWebRtcToo = [
  ['Abseil', 'Apache-2.0', 'https://github.com/abseil/abseil-cpp', inChromium('abseil-cpp/LICENSE')],
  [
    'BoringSSL',
    'Apache-2.0',
    'https://boringssl.googlesource.com/boringssl',
    raw('google/boringssl', 'f91f1447397c6719f9774dfb8e67329378e1f3d3', 'LICENSE'),
  ],
  [
    'CRC32C',
    'BSD-3-Clause',
    'https://github.com/google/crc32c',
    raw('google/crc32c', 'd3d60ac6e0f16780bcfcc825385e1d338801a558', 'LICENSE'),
  ],
  [
    'dav1d',
    'BSD-2-Clause',
    'https://code.videolan.org/videolan/dav1d',
    raw('videolan/dav1d', '1718ff9aded99f0a89f5c7940d6afb8948301e33', 'COPYING'),
  ],
  [
    'libaom',
    'BSD-2-Clause',
    'https://aomedia.googlesource.com/aom',
    'https://aomedia.googlesource.com/aom/+/c213343c8d32bcae729fe09fcba16e1f371cb23b/LICENSE?format=TEXT',
    'https://aomedia.googlesource.com/aom/+/c213343c8d32bcae729fe09fcba16e1f371cb23b/PATENTS?format=TEXT',
  ],
  [
    'libc++ and libc++abi',
    'Apache-2.0 WITH LLVM-exception',
    'https://github.com/llvm/llvm-project',
    raw('llvm/llvm-project', 'llvmorg-21.1.0', 'libcxx/LICENSE.TXT'),
    raw('llvm/llvm-project', 'llvmorg-21.1.0', 'libcxxabi/LICENSE.TXT'),
  ],
  [
    'libsrtp',
    'BSD-3-Clause',
    'https://github.com/cisco/libsrtp',
    'https://chromium.googlesource.com/chromium/deps/libsrtp.git/+/cd5d177bf1fde755ddb4c7f0d9ff7693f8b49e5e/LICENSE?format=TEXT',
  ],
  [
    'libvpx',
    'BSD-3-Clause',
    'https://chromium.googlesource.com/webm/libvpx',
    raw('webmproject/libvpx', '31af37b1bd2774d11a932c1cd9a3849328375f64', 'LICENSE'),
    raw('webmproject/libvpx', '31af37b1bd2774d11a932c1cd9a3849328375f64', 'PATENTS'),
  ],
  [
    'libyuv',
    'BSD-3-Clause',
    'https://chromium.googlesource.com/libyuv/libyuv',
    'https://chromium.googlesource.com/libyuv/libyuv.git/+/de63bd90f4396313f864ad58b65279e7894451a9/LICENSE?format=TEXT',
  ],
  ['Opus', 'BSD-3-Clause', 'https://github.com/xiph/opus', inChromium('opus/src/COPYING')],
  ['PFFFT', 'BSD-3-Clause', 'https://bitbucket.org/jpommier/pffft', inChromium('pffft/LICENSE')],
  ['RNNoise', 'BSD-3-Clause', 'https://github.com/xiph/rnnoise', inChromium('rnnoise/COPYING')],
].map(([name, license, source, ...texts]) => ({
  kind: 'code',
  name: `${name} (in WebRTC)`,
  license,
  source,
  in: ['android', 'ios'],
  texts,
}));

export const PARTS = [
  {
    kind: 'code',
    name: 'Cinny',
    license: 'AGPL-3.0-only',
    source: 'https://github.com/cinnyapp/cinny',
    in: ['client'],
    texts: [
      "Dirac's web client includes code from Cinny, © Ajay Bura and contributors.",
      { file: 'web/LICENSE' },
    ],
  },
  {
    kind: 'media',
    name: 'Twemoji Mozilla (emoji font)',
    version: '15.1.0',
    license: 'Apache-2.0 AND CC-BY-4.0',
    source: 'https://github.com/mozilla/twemoji-colr',
    in: ['client'],
    files: ['web/public/font/Twemoji.Mozilla.v15.1.0.woff2'],
    texts: [
      'https://raw.githubusercontent.com/mozilla/twemoji-colr/v0.7.0/LICENSE.md',
      spdx('Apache-2.0'),
    ],
  },
  {
    kind: 'media',
    name: 'Twemoji (emoji pictures)',
    license: 'CC-BY-4.0',
    source: 'https://github.com/twitter/twemoji',
    in: ['client'],
    files: ['web/public/font/Twemoji.Mozilla.v15.1.0.woff2'],
    texts: [
      'The emoji pictures of the emoji font are Twemoji, © Twitter, Inc and other contributors.',
      spdx('CC-BY-4.0'),
    ],
  },
  {
    kind: 'media',
    name: 'Material sound resources (notification sounds)',
    license: 'CC-BY-4.0',
    source: 'https://material.io/design/sound/sound-resources.html',
    in: ['client'],
    files: [
      'web/public/sound/invite.mp3',
      'web/public/sound/invite.ogg',
      'web/public/sound/notification.mp3',
      'web/public/sound/notification.ogg',
    ],
    texts: ['The Material sound resources are © Google.', spdx('CC-BY-4.0')],
  },
  {
    // The npm package @fontsource/inter names the license of its own files,
    // not the font's.
    kind: 'media',
    name: 'Inter (the interface font)',
    license: 'OFL-1.1',
    source: 'https://github.com/rsms/inter',
    in: ['client'],
    texts: ['https://raw.githubusercontent.com/rsms/inter/v3.19/LICENSE.txt'],
  },
  {
    // selfie_segmenter.tflite in tauri-plugin-own-calls, in test builds with
    // Dirac's own calls only.
    kind: 'code',
    name: 'MediaPipe Selfie Segmentation (finds the person before a blurred background)',
    license: 'Apache-2.0',
    source: 'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/1/selfie_segmenter.tflite',
    in: ['android'],
    texts: ['The model MediaPipe Selfie Segmentation is by Google.', spdx('Apache-2.0')],
  },
  {
    // Built from its source with src-tauri/plugins/tauri-plugin-own-calls/ios/livekit.patch.
    kind: 'code',
    name: 'LiveKit Swift SDK',
    version: LIVEKIT_SWIFT.version,
    license: 'Apache-2.0',
    source: 'https://github.com/livekit/client-sdk-swift',
    in: ['ios'],
    texts: [
      'Changed for Dirac by Marduk Institute, LLC; each changed file says how.',
      inLiveKit('NOTICE'),
      inLiveKit('LICENSE'),
    ],
  },
  {
    kind: 'code',
    name: 'react-native-webrtc (what the LiveKit Swift SDK takes from it)',
    license: 'MIT',
    source: 'https://github.com/react-native-webrtc/react-native-webrtc',
    in: ['ios'],
    texts: [
      inLiveKit('Sources/LiveKit/Broadcast/NOTICE'),
      raw('react-native-webrtc/react-native-webrtc', '124.0.4', 'LICENSE'),
    ],
  },
  {
    kind: 'code',
    name: 'Nanopb (in the LiveKit Swift SDK)',
    license: 'Zlib',
    source: 'https://github.com/nanopb/nanopb',
    in: ['ios'],
    texts: [inLiveKit('Sources/CLiveKitProto/LICENSE-nanopb.txt')],
  },
  {
    kind: 'code',
    name: 'WebRTC, as LiveKit builds it for Apple systems',
    version: LIVEKIT_SWIFT.webrtc.version,
    license: 'BSD-3-Clause AND MIT',
    source: 'https://github.com/livekit/webrtc-xcframework',
    in: ['ios'],
    texts: [
      inWebRtc('LICENSE'),
      inWebRtc('PATENTS'),
      raw('livekit/webrtc-xcframework', LIVEKIT_SWIFT.webrtc.revision, 'LICENSE'),
      ...[
        'modules/third_party/fft/LICENSE',
        'modules/third_party/g711/LICENSE',
        'modules/third_party/g722/LICENSE',
        'common_audio/third_party/ooura/LICENSE',
        'common_audio/third_party/spl_sqrt_floor/LICENSE',
      ].map(inWebRtc),
    ],
  },
  ...inWebRtcToo,
  {
    // Compiled into the npm package wasm-webp, which does not name its license.
    kind: 'code',
    name: 'libwebp',
    license: 'BSD-3-Clause',
    source: 'https://chromium.googlesource.com/webm/libwebp',
    in: ['client'],
    texts: [
      'https://raw.githubusercontent.com/webmproject/libwebp/v1.3.2/COPYING',
      'https://raw.githubusercontent.com/webmproject/libwebp/v1.3.2/PATENTS',
    ],
  },
  {
    // Compiled into the npm package libheif-js with libheif.
    kind: 'code',
    name: 'libde265',
    license: 'LGPL-3.0-or-later',
    source: 'https://github.com/strukturag/libde265',
    in: ['client'],
    texts: [
      'https://raw.githubusercontent.com/strukturag/libde265/v1.0.15/COPYING',
      spdx('GPL-3.0-or-later'),
    ],
  },
  {
    // Linked into the Windows app from the crate webview2-com-sys, which
    // brings the library without its license.
    kind: 'code',
    name: 'Microsoft Edge WebView2 loader',
    license: 'BSD-3-Clause',
    source: 'https://www.nuget.org/packages/Microsoft.Web.WebView2',
    in: ['desktop'],
    texts: [
      `Copyright (C) Microsoft Corporation. All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   * Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.
   * Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following disclaimer
in the documentation and/or other materials provided with the
distribution.
   * The name of Microsoft Corporation, or the names of its contributors
may not be used to endorse or promote products derived from this
software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.`,
    ],
  },
];

/** Dirac's own pictures: the logo in its sizes, and the people in the settings' example chat. */
export const OWN_FILES =
  /^web\/(public\/res\/(android|apple|svg)|src\/app\/features\/preferences\/pages\/art)\//;

/**
 * The license of the Android libraries, by the start of their Maven
 * coordinates: Google's repository could not be read where the list is
 * usually made, and its libraries state the same license per project.
 */
export const ANDROID_LICENSES = [
  // Google Play services, which Firebase Cloud Messaging brings, are not free
  // software: the terms are those of the Android SDK.
  ['com.google.android.gms:', 'LicenseRef-Android-SDK', 'https://developer.android.com/studio/terms'],
  ['androidx.', 'Apache-2.0', 'https://github.com/androidx/androidx'],
  ['com.google.android.material:', 'Apache-2.0', 'https://github.com/material-components/material-components-android'],
  ['com.google.android.datatransport:', 'Apache-2.0', 'https://github.com/firebase/firebase-android-sdk'],
  ['com.google.firebase:', 'Apache-2.0', 'https://github.com/firebase/firebase-android-sdk'],
  ['com.google.guava:', 'Apache-2.0', 'https://github.com/google/guava'],
  ['com.google.errorprone:', 'Apache-2.0', 'https://github.com/google/error-prone'],
  ['com.fasterxml.jackson.', 'Apache-2.0', 'https://github.com/FasterXML/jackson'],
  ['org.jetbrains.kotlin:', 'Apache-2.0', 'https://github.com/JetBrains/kotlin'],
  ['org.jetbrains.kotlinx:', 'Apache-2.0', 'https://github.com/Kotlin/kotlinx.coroutines'],
  ['org.jetbrains:annotations', 'Apache-2.0', 'https://github.com/JetBrains/java-annotations'],
  ['org.jspecify:', 'Apache-2.0', 'https://github.com/jspecify/jspecify'],
  ['javax.inject:', 'Apache-2.0', 'https://github.com/javax-inject/javax-inject'],
  // Dirac's own calls. A license that names its holders comes with the address
  // of its text.
  ['io.livekit:', 'Apache-2.0', 'https://github.com/livekit/client-sdk-android'],
  ['io.github.webrtc-sdk:', 'BSD-3-Clause', 'https://github.com/webrtc-sdk/webrtc', 'https://raw.githubusercontent.com/webrtc-sdk/webrtc/02b23792db1a0b33902ef2a9fa6707c9b01e5966/LICENSE'],
  ['com.google.ai.edge.litert:', 'Apache-2.0', 'https://github.com/google-ai-edge/LiteRT'],
  ['com.squareup.okhttp3:', 'Apache-2.0', 'https://github.com/square/okhttp'],
  ['com.squareup.okio:', 'Apache-2.0', 'https://github.com/square/okio'],
  ['com.google.protobuf:', 'BSD-3-Clause', 'https://github.com/protocolbuffers/protobuf', 'https://raw.githubusercontent.com/protocolbuffers/protobuf/v25.9/LICENSE'],
  ['com.google.dagger:', 'Apache-2.0', 'https://github.com/google/dagger'],
  ['com.github.davidliu:audioswitch', 'Apache-2.0', 'https://github.com/davidliu/audioswitch'],
  ['com.vdurmont:semver4j', 'MIT', 'https://github.com/vdurmont/semver4j', 'https://raw.githubusercontent.com/vdurmont/semver4j/v3.1.0/LICENSE.md'],
  ['com.auth0.android:jwtdecode', 'MIT', 'https://github.com/auth0/JWTDecode.Android', 'https://raw.githubusercontent.com/auth0/JWTDecode.Android/2.0.2/LICENSE'],
];
