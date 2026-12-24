import { ErrorInfo } from 'react';
import * as paths from '../../pages/paths';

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

/** The words the app's own routes are made of. */
const routeWords = new Set(
  Object.values(paths)
    .flatMap((path) => path.split('/'))
    .filter((part) => part && !part.startsWith(':'))
);

/** Which page a path is of, with `…` for the space, room, event or server in it. */
export const pageOf = (path: string): string =>
  path
    .replace(/^#/, '')
    .split(/[?#]/, 1)[0]
    .split('/')
    .map((part) => (!part || routeWords.has(part) ? part : '…'))
    .join('/');

/** An address on the web, of a page, a request or a socket. */
const WEB_ADDRESS = /\b(?:https?|wss?):\/\/[^\s"'`)]+/gi;
/** What a homeserver or a Dirac server serves besides the app's own files. */
const SERVED_PATH = /(?<![\w.%-])\/(?:_(?:matrix|synapse|dirac)|\.well-known)\/[^\s"'`)]*/gi;
/** `mxc://server/id`. */
const MEDIA_ADDRESS = /\bmxc:\/\/[^\s"'`)]+/gi;
/**
 * A user, room, alias or event, as it is or as an address has it; not the
 * `@` a browser puts between a function and its file in a stack.
 */
const NAMED_ID =
  /(?:[!@#$+]|%(?:21|40|23|24|2B))(?![a-z][a-z0-9+.-]*:\/\/)[^\s:"'`/)]+(?::|%3A)[^\s"'`/)]+/gi;
/** A room or event ID that names no server. */
const BARE_ID = /(?:[!$]|%2[14])[\w-]{20,}/gi;
/** What follows an address's path; the line and column of a stack stay. */
const ADDRESS_QUERY = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#"'`)]+)[?#][^\s:"'`)]*/gi;

/** `address`, unless it leads elsewhere than to a file of the app, as a stack's lines do. */
const ownFileOnly = (address: string): string => {
  const own = `${window.location.origin}/`;
  if (!address.startsWith(own)) return '<address>';
  return address.slice(own.length - 1).search(SERVED_PATH) === 0 ? '<address>' : address;
};

/** `text` without the people, rooms, messages and servers it names. */
export const withoutNames = (text: string): string =>
  text
    .replace(WEB_ADDRESS, ownFileOnly)
    .replace(SERVED_PATH, '<address>')
    .replace(MEDIA_ADDRESS, '<media>')
    .replace(ADDRESS_QUERY, '$1')
    .replace(NAMED_ID, '<id>')
    .replace(BARE_ID, '<id>');

/**
 * Plain-text report for bug reports. Copied only when the user asks, and
 * meant for a public issue: it leaves out people, rooms, messages and the
 * addresses of servers.
 */
export const formatErrorDetails = (scope: string, error: unknown): string => {
  const { pathname, hash } = window.location;
  const lines = [
    `Scope: ${scope}`,
    `Version: ${__APP_VERSION__}`,
    `Time: ${new Date().toISOString()}`,
    `Location: ${pageOf(pathname)}${hash ? `#${pageOf(hash)}` : ''}`,
    `User agent: ${navigator.userAgent}`,
    '',
    `Error: ${withoutNames(getErrorMessage(error))}`,
  ];
  if (error instanceof Error && error.stack) {
    lines.push('', withoutNames(error.stack));
  }
  const componentStack =
    typeof error === 'object' && error !== null ? componentStacks.get(error) : undefined;
  if (componentStack) {
    lines.push('', `Component stack:${componentStack}`);
  }
  return lines.join('\n');
};
