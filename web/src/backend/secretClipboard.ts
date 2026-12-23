import { appAnswers, appCommand, backendRuns, sessionsKeptBy } from '../app/host/ways';
import { copyToClipboard } from '../app/utils/dom';

/**
 * Copies a secret the page shows (the Recovery Key), and tells whether the
 * clipboard took it. The apps mark it as one, as they do an access token
 * (`copyAccessToken`): the system then neither previews it nor keeps it in
 * the clipboard's history. A browser has no such mark, and the iOS app takes
 * a copy only within the tap.
 */
export const copySecret = async (text: string): Promise<boolean> => {
  if ((backendRuns() === 'app' || appAnswers()) && sessionsKeptBy() !== 'ios') {
    try {
      await appCommand('plugin:dirac-host-tauri|copy_secret', { text });
      return true;
    } catch {
      // The app could not: as any other text, so that it can be kept at all.
    }
  }
  return copyToClipboard(text);
};
