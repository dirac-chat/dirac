import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// AGP 9.2 is the first stable line whose SDK reader supports repository XML v4.
// Never older than the Tauri template asks for (9.3.1 with Tauri 2.12): AGP 9.2
// refuses the template's release `optimization` block.
// Kotlin is built into AGP, including the Android library plugins.
// The app compiles against Android SDK 37 (Android 17), as Tauri 2.12's
// template asks; Android's table of minimum tool versions gives AGP 9.1.1 for
// API 37.0. It still targets 36: Android 17's rules for apps that target it
// (local network access first) come with their own change.
// The NDK is the one that builds the Rust library (NDK_HOME in the workflows
// and the build scripts). Gradle strips the library's symbols with it.
export const versions = { agp: '9.5.3', gradle: '9.9.3', kotlin: '2.2.10 (AGP built-in)', compileSdk: 37, targetSdk: 36, ndk: '27.2.12479018' };

// Tauri's template keeps the native library's symbols inside its debug build
// type, but `packaging` there is the whole app's: release builds kept them
// too, and shipped about 55 MB of symbol tables per ABI. They stay in debug
// builds only, through the variant API.
export const debugSymbolsGradle = `
// Native libraries keep their symbols in debug builds only; release builds
// are stripped (scripts/prepare-android-toolchain.mjs).
androidComponents {
    onVariants(selector().withBuildType("debug")) { variant ->
        variant.packaging.jniLibs.keepDebugSymbols.add("**/*.so")
    }
}
`;
const gradleSha256 = '4f2135b741f272acc88c168a52202a0a63fceee0cd61ee753da79694cd2b1e4b';

export function prepareAndroidToolchain(genDir) {
  const edits = new Map();
  function edit(relative, transform) {
    const path = join(genDir, relative);
    edits.set(path, transform(readFileSync(path, 'utf8')));
  }
  function replaceRequired(text, pattern, replacement, label) {
    if (!pattern.test(text)) throw new Error(`Cannot update Android tooling: ${label} missing`);
    return text.replace(pattern, replacement);
  }
  for (const relative of ['build.gradle.kts', 'buildSrc/build.gradle.kts']) {
    edit(relative, (text) => {
      text = replaceRequired(text, /com\.android\.tools\.build:gradle:[^"\s]+/g,
        `com.android.tools.build:gradle:${versions.agp}`, `${relative} AGP dependency`);
      if (relative === 'build.gradle.kts') {
        text = text.replace(/^\s*classpath\("org\.jetbrains\.kotlin:kotlin-gradle-plugin:[^"\s]+"\)\s*\r?\n/gm, '');
      }
      return text;
    });
  }
  // Replaces the one active `key = <number>` line, never a mention in a
  // comment, and fails unless there is exactly one.
  // Where the comments are (line and block), skipping over string literals
  // so that a `//` inside a URL starts none.
  function commentRanges(text) {
    const ranges = [];
    let i = 0;
    while (i < text.length) {
      const pair = text.slice(i, i + 2);
      if (text[i] === '"' || text[i] === "'") {
        const quote = text[i];
        i += 1;
        while (i < text.length && text[i] !== quote && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
        i += 1;
      } else if (pair === '//' || pair === '/*') {
        const close = pair === '//' ? text.indexOf('\n', i) : text.indexOf('*/', i + 2);
        const end = close < 0 ? text.length : close + (pair === '//' ? 0 : 2);
        ranges.push([i, end]);
        i = end;
      } else {
        i += 1;
      }
    }
    return ranges;
  }
  function replaceDeclaration(text, key, value) {
    const pattern = new RegExp(`^([ \\t]*)${key}[ \\t]*=[ \\t]*\\d+[ \\t]*(\\r?)$`, 'gm');
    const comments = commentRanges(text);
    const found = [...text.matchAll(pattern)].filter(({ index }) => !comments.some(([from, to]) => index >= from && index < to));
    if (found.length !== 1) throw new Error(`Cannot update Android tooling: expected one ${key} declaration, found ${found.length}`);
    const [match] = found;
    const [, indent, cr] = match;
    return `${text.slice(0, match.index)}${indent}${key} = ${value}${cr}${text.slice(match.index + match[0].length)}`;
  }
  function property(text, key, value) {
    const pattern = new RegExp(`^${key.replaceAll('.', '\\.')}=[^\\r\\n]*`, 'm');
    return pattern.test(text) ? text.replace(pattern, () => `${key}=${value}`) : `${text.trimEnd()}\n${key}=${value}\n`;
  }
  edit('gradle/wrapper/gradle-wrapper.properties', (text) => {
    text = property(text, 'distributionUrl', `https\\://services.gradle.org/distributions/gradle-${versions.gradle}-bin.zip`);
    return property(text, 'distributionSha256Sum', gradleSha256);
  });
  edit('gradle.properties', (text) => {
    return text.replace(/^(android\.(?:builtInKotlin|newDsl|nonFinalResIds))=[^\r\n]*\r?\n?/gm, '');
  });
  edit('app/build.gradle.kts', (text) => {
    text = text.replace(/^\s*id\("org.jetbrains.kotlin.android"\)\s*\r?\n/gm, '');
    text = text.replace(/\s*kotlinOptions\s*\{\s*jvmTarget\s*=\s*"1.8"\s*\}/g, '');
    if (text.includes('kotlinOptions')) throw new Error('Unrecognized app Kotlin configuration');
    // AGP's lint Kotlin analyzer crashes on applied .gradle.kts scripts
    // (Android issue 430991549). Keep lint enabled and use equivalent Groovy.
    // Tauri 2.12 writes the path as file("..."), earlier versions as a string.
    text = text.replace(/apply\(from = (?:file\()?"tauri\.build\.gradle\.kts"\)?\)/, 'apply(from = "tauri-dependencies.gradle")');
    if (!text.includes('apply(from = "tauri-dependencies.gradle")')) {
      throw new Error('Cannot update Android tooling: app Tauri dependency script missing');
    }
    // The template's `packaging { jniLibs.keepDebugSymbols.add(...) }` in its
    // debug build type (see debugSymbolsGradle).
    text = text.replace(/^[ \t]*packaging[ \t]*\{\s*(?:jniLibs\.keepDebugSymbols\.add\("[^"\r\n]*"\)\s*)*\}[ \t]*\r?\n/m, '');
    if (!text.includes('variant.packaging.jniLibs.keepDebugSymbols')) text = `${text.trimEnd()}\n${debugSymbolsGradle}`;
    if (text.split('keepDebugSymbols').length !== 2) throw new Error('Cannot update Android tooling: unrecognized keepDebugSymbols configuration');
    text = replaceDeclaration(text, 'compileSdk', versions.compileSdk);
    text = replaceDeclaration(text, 'targetSdk', versions.targetSdk);
    if (!text.includes('compileOptions {')) {
      text = replaceRequired(text, /android\s*\{/, `android {\n    compileOptions {\n        sourceCompatibility = JavaVersion.VERSION_1_8\n        targetCompatibility = JavaVersion.VERSION_1_8\n    }`, 'app Android block');
    }
    text = text.replace(/^[ \t]*ndkVersion[ \t]*=[^\r\n]*\r?\n/gm, '');
    text = replaceRequired(text, /android\s*\{(\r?\n)/, (_, eol) => `android {${eol}    ndkVersion = "${versions.ndk}"${eol}`, 'app Android block');
    // APK assembly only runs fatal lint checks. Include local plugin modules
    // so their Kotlin is checked alongside the generated activity and services.
    if (!text.includes('// Dirac Android API checks')) {
      text += `
// Dirac Android API checks
android {
    lint {
        checkDependencies = true
        fatal += "NewApi"
    }
}
`;
    }
    return text;
  });
  edit('settings.gradle', (text) => {
    const line = "apply from: '../../../scripts/android-gradle-settings.gradle'";
    return text.includes(line) ? text : `${text.trimEnd()}\n\n${line}\n`;
  });
  const sourceDir = join(genDir, 'buildSrc/src');
  const tasks = readdirSync(sourceDir, { recursive: true }).filter((p) => /(^|[\\/])BuildTask\.kt$/.test(p));
  if (tasks.length !== 1) throw new Error(`Expected one generated BuildTask.kt, found ${tasks.length}`);
  edit(join('buildSrc/src', tasks[0]), (text) => {
    if (!text.includes('project.exec {')) {
      if (!text.includes('execOperations.exec {')) throw new Error('Unrecognized generated Rust build task');
      return text;
    }
    text = `import javax.inject.Inject\nimport org.gradle.process.ExecOperations\n${text}`;
    text = replaceRequired(text, /open class BuildTask : DefaultTask\(\) \{/,
      'open class BuildTask @Inject constructor(private val execOperations: ExecOperations) : DefaultTask() {', 'BuildTask declaration');
    return text.replaceAll('project.exec {', 'execOperations.exec {');
  });
  // Validate every expected template before writing any changes.
  for (const [path, text] of edits) {
    if (readFileSync(path, 'utf8') !== text) writeFileSync(path, text);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareAndroidToolchain(process.argv[2] ?? 'src-tauri/gen/android');
  console.log(`Android tooling: AGP ${versions.agp}, Gradle ${versions.gradle}, Kotlin ${versions.kotlin}`);
}
