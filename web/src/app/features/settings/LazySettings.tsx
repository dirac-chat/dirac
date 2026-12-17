import React, { lazy } from 'react';
import type { SettingsProps } from './Settings';

const SettingsImpl = lazy(() =>
  import('./Settings').then((module) => ({ default: module.Settings }))
);

/**
 * Lazy-loaded user settings modal body. Rendered inside `SettingsModal`, which
 * owns the `<Suspense fallback={null}>` boundary above its `<FocusTrap>`.
 */
export function Settings(props: SettingsProps) {
  return <SettingsImpl {...props} />;
}
