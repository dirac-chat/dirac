import type { CallOutput } from '../../utils/shellCall';

const NAMES: Record<CallOutput['kind'], string> = {
  earpiece: 'Earpiece',
  speaker: 'Speakerphone',
  wired: 'Wired headphones',
  bluetooth: 'Bluetooth headset',
};

export const outputName = ({ kind, name }: Pick<CallOutput, 'kind' | 'name'>): string =>
  kind === 'bluetooth' && name ? `${name} (Bluetooth)` : NAMES[kind];
