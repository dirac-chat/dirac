import type { PackImage } from '../../plugins/custom-emoji/types';

const entries = new Map<string, NonNullable<PackImage['info']>>();
const listeners = new Set<() => void>();
let scheduled = false;
let generation = 0;
export const packMediaGeneration = () => generation;
export const clearPackMediaRegistry = () => {
  generation += 1;
  entries.clear();
  listeners.forEach((listener) => listener());
};
export const registerPackMedia = (mxc: string, info: PackImage['info'] = {}) => {
  if (!mxc.startsWith('mxc://')) return;
  if (entries.has(mxc) && Object.keys(info).length === 0) return;
  if (JSON.stringify(entries.get(mxc)) === JSON.stringify(info)) return;
  entries.delete(mxc);
  entries.set(mxc, info);
  while (entries.size > 8000) entries.delete(entries.keys().next().value!);
  if (!scheduled) {
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      listeners.forEach((listener) => listener());
    });
  }
};
export const getRegisteredPackMedia = (mxc?: string) => (mxc ? entries.get(mxc) : undefined);
export const subscribePackMedia = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const packVariantKey = (mxc: string, size: number, animated: boolean) =>
  JSON.stringify(['pack-v1', mxc, size, animated]);

export const packVariantOwner = (key: string): string => {
  if (!key.startsWith('[')) return key;
  try {
    const value = JSON.parse(key);
    return value[0] === 'pack-v1' && typeof value[1] === 'string' ? value[1] : key;
  } catch {
    return key;
  }
};
