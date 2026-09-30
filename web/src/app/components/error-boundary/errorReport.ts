import { ErrorInfo } from 'react';

// Boundaries receive the component stack in `onError`, but fallbacks only get
// the error. Remember the stack per error so "Copy details" can include it.
const componentStacks = new WeakMap<object, string>();

export const getErrorMessage = (error: unknown): string => {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
};

export const reportBoundaryError = (scope: string, error: unknown, info?: ErrorInfo) => {
  const componentStack = info?.componentStack ?? undefined;
  if (componentStack && typeof error === 'object' && error !== null) {
    componentStacks.set(error, componentStack);
  }
  // eslint-disable-next-line no-console
  console.error(
    `[${scope}] crashed and was contained by an error boundary:`,
    error,
    componentStack
  );
};

/** Plain-text report for bug reports. Copied only when the user asks. */
export const formatErrorDetails = (scope: string, error: unknown): string => {
  const lines = [
    `Scope: ${scope}`,
    `Version: ${__APP_VERSION__}`,
    `Time: ${new Date().toISOString()}`,
    `Location: ${window.location.pathname}${window.location.hash}`,
    `User agent: ${navigator.userAgent}`,
    '',
    `Error: ${getErrorMessage(error)}`,
  ];
  if (error instanceof Error && error.stack) {
    lines.push('', error.stack);
  }
  const componentStack =
    typeof error === 'object' && error !== null ? componentStacks.get(error) : undefined;
  if (componentStack) {
    lines.push('', `Component stack:${componentStack}`);
  }
  return lines.join('\n');
};
