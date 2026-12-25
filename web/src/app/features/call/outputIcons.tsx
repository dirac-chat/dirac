import React from 'react';
import { IconSrc, Icons } from 'folds';
import type { CallOutput } from '../../utils/shellCall';

const line = {
  stroke: 'currentColor',
  strokeWidth: 2,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const;

function Bluetooth() {
  return <path d="M7 7l10 10-5 5V2l5 5L7 17" {...line} />;
}

/** A plug on its cable: the headphones themselves stand for the call's sound, on or off. */
function Plug() {
  return <path d="M12 2v4M9 6h6v5a3 3 0 0 1-6 0zM12 14v3a4 4 0 0 0 4 4h2" {...line} />;
}

export const outputIcon: Record<CallOutput['kind'], IconSrc> = {
  earpiece: Icons.Phone,
  speaker: Icons.VolumeHigh,
  wired: Plug,
  bluetooth: Bluetooth,
};
