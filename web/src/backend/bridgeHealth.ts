/**
 * What the app's last check of its way to the backend found
 * (`TauriTransport.check`), for the banner that offers a restart: the
 * channel that carries the backend's messages stopped, a call to the app
 * never came back, or nothing the app answers reaches the page any more.
 * Unset while the way is fine, or where nothing checks it.
 */
export type BridgeFault = 'channel' | 'send' | 'nothing';

let fault: BridgeFault | undefined;
const listeners = new Set<() => void>();

export const bridgeFault = (): BridgeFault | undefined => fault;

export const setBridgeFault = (next: BridgeFault | undefined): void => {
  if (next === fault) return;
  fault = next;
  listeners.forEach((listener) => listener());
};

export const onBridgeFault = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
