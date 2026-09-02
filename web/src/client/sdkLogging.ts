import loglevel from 'loglevel';
import { logger } from 'matrix-js-sdk/lib/logger';

// matrix-js-sdk logs at DEBUG by default, and the Rust crypto crate's tracing
// output (INFO spans with multi-line "at … / in …" bodies) is relayed through
// the same logger. In a busy session that is thousands of console entries per
// hour. Each one costs main-thread time to format (the Rust side still formats
// its lines before handing them over; only the console call is skipped), and
// with devtools open the console itself starts to lag. This caps the SDK
// logger at a configurable level. `localStorage.dirac_log_level` overrides the
// default the app passes in ('trace' | 'debug' | 'info' | 'warn' | 'error' |
// 'silent'); reload to apply. Logging out clears localStorage, so the override
// does not survive a logout.
//
// loglevel binds each logger's methods at setLevel()/rebuild() time through the
// logger's `methodFactory`, and the js-sdk pins every logger (root and each
// getChild()) to DEBUG at creation. Wrapping the factory is the one hook that
// reaches all of them. Children created later copy the root's factory
// (js-sdk's getPrefixedLogger does that explicitly); children that already
// exist (the js-sdk creates at least one at module load, "RoomStickyEvents")
// are found through loglevel's registry and rebuilt as well. All js-sdk
// loggers are named "matrix" or "matrix-<child>".

export type SdkLogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'silent';

export const SDK_LOG_LEVEL_KEY = 'dirac_log_level';

const LEVEL_RANK: Record<SdkLogLevel, number> = {
  trace: 0,
  debug: 1,
  info: 2,
  warn: 3,
  error: 4,
  silent: 5,
};

// Warn-level lines the SDK emits for every relation (edit, reaction, poll
// response) whose target is not in the loaded timeline window: it parks such
// events instead of guessing a timeline. Dozens per room open, and nothing a
// user or dirac can act on. Dropped unless the level is set below 'warn'.
//
// The Rust crypto store logs one warning per imported room key it already holds
// a better copy of. A backup restore of a large account produces thousands in a
// row; the discard is the correct outcome, and there is nothing to act on.
const BENIGN_SDK_WARNING_PREFIXES = [
  'EventTimelineSet.addEventToTimeline: Ignoring ',
  'EventTimelineSet.insertEventIntoTimeline: Ignoring ',
  'EventTimelineSet:canContain event encountered which cannot be added to any timeline',
];
// Matched anywhere in the message: the Rust tracing layer adds the level and
// target in front ("WARN matrix_sdk_crypto::store: …"), and that framing is
// the wasm build's to change.
const BENIGN_SDK_WARNING_FRAGMENTS = [
  'Received a megolm room key that we already have a better version of',
];

// loglevel only ever builds these five; `log` is an alias of `debug`.
type LogMethodName = 'trace' | 'debug' | 'info' | 'warn' | 'error';
type LoggingMethod = (...args: unknown[]) => void;
export type MethodFactory = (
  methodName: LogMethodName,
  level: number,
  loggerName: string | symbol
) => LoggingMethod;
type ConfigurableLogger = { methodFactory: MethodFactory; rebuild: () => void };

export const isSdkLogLevel = (value: unknown): value is SdkLogLevel =>
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(LEVEL_RANK, value);

export const readSdkLogLevel = (fallback: SdkLogLevel): SdkLogLevel => {
  try {
    const stored = localStorage.getItem(SDK_LOG_LEVEL_KEY);
    if (isSdkLogLevel(stored)) return stored;
  } catch {
    // storage blocked or unavailable
  }
  return fallback;
};

export const isBenignSdkWarning = (args: unknown[]): boolean => {
  const message = args.find((arg): arg is string => typeof arg === 'string');
  if (message === undefined) return false;
  return (
    BENIGN_SDK_WARNING_PREFIXES.some((prefix) => message.startsWith(prefix)) ||
    BENIGN_SDK_WARNING_FRAGMENTS.some((fragment) => message.includes(fragment))
  );
};

const noop: LoggingMethod = () => undefined;

// Unknown names (a future loglevel) are kept rather than silenced.
const methodRank = (methodName: LogMethodName): number =>
  LEVEL_RANK[methodName] ?? LEVEL_RANK.error;

// Wraps a loglevel methodFactory so methods below `level` become no-ops and,
// at 'warn' or above, the benign SDK warnings are dropped. The wrapper keeps
// `this` intact: the js-sdk's factory reads `this.prefix` when a method runs.
export const wrapMethodFactory = (base: MethodFactory, level: SdkLogLevel): MethodFactory => {
  const threshold = LEVEL_RANK[level];
  const dropBenign = threshold >= LEVEL_RANK.warn;
  return function wrapped(this: unknown, methodName, logLevel, loggerName) {
    if (methodRank(methodName) < threshold) return noop;
    const method = base.call(this, methodName, logLevel, loggerName);
    if (methodName === 'warn' && dropBenign) {
      return function filteredWarn(this: unknown, ...args: unknown[]) {
        if (isBenignSdkWarning(args)) return;
        method.apply(this, args);
      };
    }
    return method;
  };
};

let baseFactory: MethodFactory | undefined;

const isSdkLoggerName = (name: string): boolean => name === 'matrix' || name.startsWith('matrix-');

const isConfigurable = (value: unknown): value is ConfigurableLogger =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as Partial<ConfigurableLogger>).rebuild === 'function' &&
  typeof (value as Partial<ConfigurableLogger>).methodFactory === 'function';

// Applies `level` to every js-sdk logger that exists now (root and children, via
// loglevel's registry) and, through the copied factory, to every child created
// afterward. Safe to call again with a new level: it always wraps the original
// factory, never a previous wrapper, and revisits existing children.
export const configureSdkLogging = (level: SdkLogLevel): SdkLogLevel => {
  if (!isConfigurable(logger)) return level;
  if (!baseFactory) baseFactory = logger.methodFactory;
  const wrapped = wrapMethodFactory(baseFactory, level);
  const targets: ConfigurableLogger[] = [logger];
  Object.entries(loglevel.getLoggers()).forEach(([name, child]) => {
    if (isSdkLoggerName(name) && isConfigurable(child) && (child as unknown) !== logger) {
      targets.push(child);
    }
  });
  targets.forEach((target) => {
    Object.assign(target, { methodFactory: wrapped });
    target.rebuild();
  });
  return level;
};
