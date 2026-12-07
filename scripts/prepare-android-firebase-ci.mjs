import { appendFileSync, writeFileSync } from 'node:fs';
import { firebaseRequired } from './prepare-android-firebase.mjs';

export function configureCiFirebase(env, config = new URL('../src-tauri/google-services.json', import.meta.url), log = console.log) {
  function report(message, annotation) {
    if (annotation) log(`::${annotation}::${message}`);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${message}\n`);
    return annotation === 'error' ? 1 : 0;
  }

  const json = env.ANDROID_GOOGLE_SERVICES_JSON;
  if (!json) {
    return firebaseRequired(env.DIRAC_REQUIRE_FIREBASE ?? '')
      ? report('Android requires Firebase, but ANDROID_GOOGLE_SERVICES_JSON is missing.', 'error')
      : report('This Android build runs without push because ANDROID_GOOGLE_SERVICES_JSON is missing.', 'warning');
  }

  let apps;
  try {
    apps = JSON.parse(json)?.client;
  } catch {
    // The parser's error may include a snippet of the supplied secret.
  }
  const bothApps = Array.isArray(apps) && ['chat.dirac', 'chat.dirac.dev'].every((appId) =>
    apps.some((app) => app?.client_info?.android_client_info?.package_name === appId));
  if (!bothApps) {
    return report('ANDROID_GOOGLE_SERVICES_JSON must contain both Dirac Android app registrations.', 'error');
  }
  writeFileSync(config, json, { mode: 0o600 });
  return report('Firebase is configured for this Android build.');
}

if (import.meta.main) process.exitCode = configureCiFirebase(process.env);
