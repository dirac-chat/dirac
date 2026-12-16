import { diagnostics } from '../app/utils/diagnostics';

/** Which side of the native connection has stopped responding. */
export type BridgeFault = 'channel' | 'send' | 'nothing';

let fault: BridgeFault | undefined;
const listeners = new Set<() => void>();

export const bridgeFault = (): BridgeFault | undefined => fault;

export const setBridgeFault = (next: BridgeFault | undefined): void => {
  if (next === fault) return;
  fault = next;
  if (next) diagnostics.note('link-check', { verdict: next });
  listeners.forEach((listener) => listener());
};

export const onBridgeFault = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

let away = false;
export const nativeAway = () => away;
export const setNativeAway = (value: boolean) => {
  away = value;
};
