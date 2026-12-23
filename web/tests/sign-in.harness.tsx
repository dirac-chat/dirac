// The whole app on homeservers the page plays (`support/signInApp.tsx`),
// started as the app's own first module does (`src/boot.ts`): the browser's
// storage is seen to before any other module reads it.

import { installPageStorage } from '../src/backend/pageStorage';
import type { SignInControl, SignInStart } from './support/signInWorld';

declare global {
  interface Window {
    signIn: SignInControl;
    signInStart?: SignInStart;
  }
}

installPageStorage()
  .then(() => import('./support/signInApp'))
  .catch((error: unknown) => {
    throw error;
  });
