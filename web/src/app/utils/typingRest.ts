/**
 * Whether somebody is typing, in any field: a dialog that opens by itself
 * waits for them (`usePromptTurn`), or leaves them the focus (`DialogTrap`).
 */

const MODIFIERS = ['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'CapsLock'];

let lastTyped = -Infinity;
/** A word is being composed: it can take long between two keys. */
let composing = false;

const now = () => performance.now();

if (typeof document !== 'undefined') {
  const typed = () => {
    lastTyped = now();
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

/** For how long nobody has typed, in milliseconds. */
export const typingRest = (): number => (composing ? 0 : now() - lastTyped);

/**
 * Calls `then` once nobody has typed for `rest`, and after `limit` whether or
 * not. The function returned gives up waiting.
 */
export const whenTypingRests = (rest: number, then: () => void, limit = Infinity): (() => void) => {
  const start = now();
  let timer: ReturnType<typeof setTimeout>;
  const look = () => {
    const missing = Math.min(rest - typingRest(), limit - (now() - start));
    if (missing <= 0) then();
    else timer = setTimeout(look, Math.ceil(missing));
  };
  look();
  return () => clearTimeout(timer);
};
