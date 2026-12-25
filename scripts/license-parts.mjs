// What the apps ship that no package manager knows of, for scripts/licenses.mjs:
// fonts, sounds, code taken over, and libraries that come inside a package
// without being named by it. `texts` are web addresses of the license and
// notice texts, at a fixed version, or the text itself. `files` are the files
// of the repository a part is; scripts/licenses.test.mjs fails when a font,
// sound or picture of the web client is neither here nor in `OWN_FILES`.

const spdx = (id) =>
  `https://raw.githubusercontent.com/spdx/license-list-data/v3.27.0/text/${id}.txt`;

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
];
