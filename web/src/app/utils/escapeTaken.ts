/** Escape key presses that something with the focus used. */
const taken = new WeakSet<Event>();

/**
 * Notes that the editor with the focus used this Escape (to close its
 * suggestions or to end an edit): the room behind it is not read for it.
 */
export const takeEscape = (evt: Event): void => {
  taken.add(evt);
};

/** Whether the editor with the focus used this Escape (`takeEscape`). */
export const escapeTaken = (evt: Event): boolean => taken.has(evt);
