// The whole app on homeservers the page plays (`support/signInApp.tsx`),
// started as the app's own first module does (`src/boot.ts`): the base styles
// come before all others, and the browser's storage is seen to before any other
// module reads it.

import '@fontsource/inter/variable.css';
import 'folds/dist/style.css';
import '../src/index.css';
import '../src/colors.css';
import { installPageStorage } from '../src/backend/pageStorage';
import type { SignInControl, SignInStart } from './support/signInWorld';

declare global {
  interface Window {
    signIn: SignInControl;
    signInStart?: SignInStart;
    /** What a check plays the desktop app with: what was opened in its own window, and whether that can. */
    proxiedShell: { opened: { url: string; back: string }[]; noWindow: boolean };
  }
}

installPageStorage()
  .then(() => import('./support/signInApp'))
  .catch((error: unknown) => {
    throw error;
  });
