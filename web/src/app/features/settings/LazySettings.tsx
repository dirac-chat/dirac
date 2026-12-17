import React from 'react';
import type { SettingsProps } from './Settings';
import { lazyPart } from '../../components/lazy-part';

const SettingsImpl = lazyPart<SettingsProps>(() =>
  import('./Settings').then((module) => module.Settings)
);

/**
 * Lazy-loaded user settings modal body. Rendered inside `SettingsModal`, which
 * owns the `Suspense` and the boundary that says when it could not be loaded.
 */
export function Settings(props: SettingsProps) {
  return <SettingsImpl {...props} />;
}
