// Imported first by a page that runs the whole app: what the app's own start
// (`src/boot.ts`) does about the browser's storage before any module reads it.
import { installPageStorage } from '../../src/backend/pageStorage';

installPageStorage().catch(() => undefined);
