import React from 'react';
import { usePWAInstall, usePWAInstallState } from '../../hooks/usePWAInstall';
import { PWAInstallPrompt } from './PWAInstallPrompt';

export function PWAInstallRenderer() {
  usePWAInstall();
  const state = usePWAInstallState();

  if (!state?.visible) return null;
  return <PWAInstallPrompt />;
}
