/**
 * Keeps an Enter that is held down from what gets the focus next: its repeats
 * would press a button there, or send the form of a field. Ends with the key
 * let go or pressed anew.
 */
export const swallowHeldEnter = (): void => {
  const held = new AbortController();
  const { signal } = held;
  window.addEventListener(
    'keydown',
    (evt) => {
      if (evt.key !== 'Enter') return;
      if (!evt.repeat) {
        held.abort();
        return;
      }
      evt.preventDefault();
      evt.stopImmediatePropagation();
    },
    { capture: true, signal }
  );
  window.addEventListener('keyup', ({ key }) => key === 'Enter' && held.abort(), {
    capture: true,
    signal,
  });
  window.addEventListener('blur', () => held.abort(), { signal });
};
