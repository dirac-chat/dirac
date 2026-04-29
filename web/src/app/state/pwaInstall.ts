import { atom } from 'jotai';

export interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<{ outcome: 'accepted' | 'dismissed' }>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export type PWAInstallState = {
  deferredPrompt: BeforeInstallPromptEvent;
  visible: boolean;
};

export const pwaInstallAtom = atom<PWAInstallState | undefined>(undefined);
