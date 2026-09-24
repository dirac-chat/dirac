import type { IRtcTransport } from 'matrix-widget-api';
import { HTTPError, MatrixError, type MatrixClient } from 'matrix-js-sdk';

export const RTC_FOCI_WELL_KNOWN_KEY = 'org.matrix.msc4143.rtc_foci';

export type LivekitRtcTransport = IRtcTransport & {
  type: 'livekit';
  livekit_service_url: string;
};

export const isLivekitTransport = (transport: unknown): transport is LivekitRtcTransport =>
  typeof transport === 'object' &&
  transport !== null &&
  (transport as IRtcTransport).type === 'livekit' &&
  typeof (transport as { livekit_service_url?: unknown }).livekit_service_url === 'string';

/**
 * Reads the legacy `.well-known` `org.matrix.msc4143.rtc_foci` list as RTC transports.
 * Entries without a `type` but with a `livekit_service_url` are treated as livekit.
 */
export const getWellKnownRtcTransports = (
  wellKnown: Record<string, unknown> | undefined
): IRtcTransport[] => {
  const foci = wellKnown?.[RTC_FOCI_WELL_KNOWN_KEY];
  if (!Array.isArray(foci)) return [];

  return foci.flatMap((focus): IRtcTransport[] => {
    if (typeof focus !== 'object' || focus === null) return [];
    const entry = focus as Record<string, unknown>;
    if (typeof entry.type === 'string') return [entry as IRtcTransport];
    if (typeof entry.livekit_service_url === 'string') return [{ ...entry, type: 'livekit' }];
    return [];
  });
};

const UNSUPPORTED_HTTP_STATUSES = [404, 405, 501];

/**
 * Whether an error from the `/rtc/transports` endpoint means the homeserver does not
 * implement it (as opposed to a transient failure). A reverse proxy's non-JSON 404 page
 * surfaces as a plain HTTPError rather than a MatrixError.
 */
export const isRtcTransportsUnsupportedError = (error: unknown): boolean =>
  error instanceof HTTPError &&
  ((error.httpStatus !== undefined && UNSUPPORTED_HTTP_STATUSES.includes(error.httpStatus)) ||
    (error instanceof MatrixError &&
      (error.errcode === 'M_UNRECOGNIZED' || error.errcode === 'M_NOT_FOUND')));

/**
 * Resolves the RTC transports to hand to Element Call: the homeserver's MSC4143
 * `/rtc/transports` list, falling back to `.well-known` rtc_foci when the endpoint is
 * unavailable or lists no livekit transport (Element Web applies the same fallback).
 * Rethrows the endpoint error when there is no fallback, so the widget gets a proper error.
 */
export const resolveRtcTransports = async (
  fetchTransports: () => Promise<IRtcTransport[]>,
  wellKnownTransports: IRtcTransport[]
): Promise<IRtcTransport[]> => {
  let transports: IRtcTransport[];
  try {
    transports = await fetchTransports();
  } catch (e) {
    if (wellKnownTransports.length > 0) return wellKnownTransports;
    throw e;
  }
  // Element Call only uses livekit transports; keep any others but let .well-known supply livekit.
  if (!transports.some(isLivekitTransport) && wellKnownTransports.length > 0) {
    return [...transports, ...wellKnownTransports];
  }
  return transports;
};

// One `/rtc/transports` request per client session, shared by the call widget driver and
// the call UI gating. Transient failures are evicted after a short delay so a later call can
// retry without every room list item re-requesting at once.
export const TRANSIENT_ERROR_RETRY_MS = 60_000;
type TransportsCacheEntry = { request: Promise<IRtcTransport[]>; retryAfter?: number };
const homeserverTransports = new WeakMap<MatrixClient, TransportsCacheEntry>();

export const getHomeserverRtcTransports = (mx: MatrixClient): Promise<IRtcTransport[]> => {
  const cached = homeserverTransports.get(mx);
  if (cached && (cached.retryAfter === undefined || Date.now() < cached.retryAfter)) {
    return cached.request;
  }

  const entry: TransportsCacheEntry = {
    request: mx._unstable_getRTCTransports().then(
      (transports) => (Array.isArray(transports) ? (transports as IRtcTransport[]) : []),
      (error: unknown) => {
        if (!isRtcTransportsUnsupportedError(error)) {
          entry.retryAfter = Date.now() + TRANSIENT_ERROR_RETRY_MS;
        }
        throw error;
      }
    ),
  };
  homeserverTransports.set(mx, entry);
  return entry.request;
};

// Resolved "homeserver advertises a livekit transport" flags, readable synchronously.
const livekitSupportCache = new WeakMap<MatrixClient, boolean>();
const livekitSupportListeners = new Set<() => void>();
// Pending re-queries after a transient error; only kept while someone is subscribed.
const livekitSupportRetries = new Map<MatrixClient, ReturnType<typeof setTimeout>>();

export const peekHomeserverLivekitSupport = (mx: MatrixClient): boolean | undefined =>
  livekitSupportCache.get(mx);

export const subscribeHomeserverLivekitSupport = (listener: () => void): (() => void) => {
  livekitSupportListeners.add(listener);
  return () => {
    livekitSupportListeners.delete(listener);
    if (livekitSupportListeners.size > 0) return;
    livekitSupportRetries.forEach((timer) => clearTimeout(timer));
    livekitSupportRetries.clear();
  };
};

export const loadHomeserverLivekitSupport = async (mx: MatrixClient): Promise<boolean> => {
  const known = livekitSupportCache.get(mx);
  if (known !== undefined) return known;

  let supported: boolean;
  try {
    supported = (await getHomeserverRtcTransports(mx)).some(isLivekitTransport);
  } catch (e) {
    // Only remember a definite "not implemented"; transient errors are retried later.
    if (!isRtcTransportsUnsupportedError(e)) {
      if (livekitSupportListeners.size > 0 && !livekitSupportRetries.has(mx)) {
        livekitSupportRetries.set(
          mx,
          setTimeout(() => {
            livekitSupportRetries.delete(mx);
            if (livekitSupportListeners.size > 0) {
              loadHomeserverLivekitSupport(mx).catch(() => undefined);
            }
          }, TRANSIENT_ERROR_RETRY_MS)
        );
      }
      return false;
    }
    supported = false;
  }

  if (livekitSupportCache.get(mx) !== supported) {
    livekitSupportCache.set(mx, supported);
    livekitSupportListeners.forEach((listener) => listener());
  }
  return supported;
};
