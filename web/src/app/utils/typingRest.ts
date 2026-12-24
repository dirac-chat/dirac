/**
 * Whether somebody is typing, in any field: a dialog that opens by itself
 * waits for them (`usePromptTurn`), or leaves them the focus (`DialogTrap`).
 */

const MODIFIERS = ['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'CapsLock'];

/** While somebody types, the page looks this often whether it hears them. */
const BEAT_MS = 100;
/** A look that comes later than this: the page stood still, and heard nobody. */
const STOOD_STILL_MS = 200;
/** Longer than anything waits for: there is no need to look any more. */
const RESTED_MS = 5000;

/** For how long nobody had typed at the last look. */
let rested = Infinity;
let lookedAt = 0;
let beat: ReturnType<typeof setTimeout> | undefined;
/** A word is being composed: it can take long between two keys. */
let composing = false;

const now = () => performance.now();

/**
 * For how long nobody has typed. While the page stands still, keys wait to be
 * told, and can be told only after a timer that is due: that time is no rest.
 */
const restNow = (): number => {
  const since = now() - lookedAt;
  // Nobody types in a hidden page, whose timers are slow.
  const stoodStill = beat !== undefined && since > STOOD_STILL_MS && !document.hidden;
  return stoodStill ? rested : rested + since;
};

const look = () => {
  rested = restNow();
  lookedAt = now();
  beat = rested < RESTED_MS ? setTimeout(look, BEAT_MS) : undefined;
};

if (typeof document !== 'undefined') {
  const typed = () => {
    rested = 0;
    lookedAt = now();
    beat ??= setTimeout(look, BEAT_MS);
  };
  document.addEventListener(
    'keydown',
    ({ key }) => {
      if (!MODIFIERS.includes(key)) typed();
    },
    true
  );
  // An on-screen keyboard and dictation write without a key.
  document.addEventListener('beforeinput', typed, true);
  document.addEventListener(
    'compositionstart',
    () => {
      composing = true;
      typed();
    },
    true
  );
  const composed = () => {
    if (!composing) return;
    composing = false;
    typed();
  };
  document.addEventListener('compositionend', composed, true);
  // The field can go in the middle of a word, and its end is then not told.
  document.addEventListener('focusout', composed, true);
}

/** For how long nobody has typed, in milliseconds, as far as the page could hear. */
export const typingRest = (): number => (composing ? 0 : restNow());

/**
 * Calls `then` once nobody has typed for `rest`, and after `limit` whether or
 * not. The function returned gives up waiting.
 */
export const whenTypingRests = (rest: number, then: () => void, limit = Infinity): (() => void) => {
  const start = now();
  let timer: ReturnType<typeof setTimeout>;
  const check = () => {
    const missing = Math.min(rest - typingRest(), limit - (now() - start));
    if (missing <= 0) then();
    else timer = setTimeout(check, Math.ceil(missing));
  };
  check();
  return () => clearTimeout(timer);
};
