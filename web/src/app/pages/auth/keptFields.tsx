import React, { ReactNode, createContext, useCallback, useContext, useState } from 'react';

/**
 * What the user typed into the fields of a sign-in page, by field name, so
 * that it outlives the form: picking another homeserver mounts the page's
 * form anew for that server, and the form takes back what was typed in it.
 * It lives in memory only, for as long as the scope does: one page of the
 * sign-in flow (or of Add Account). Leaving the page drops it.
 */
type KeptFields = {
  values: Map<string, string>;
  /** The field that had the focus as its form went, and where its caret was. */
  focus?: { name: string; start: number | null; end: number | null };
};

const KeptFieldsContext = createContext<KeptFields | null>(null);

/** Keeps what is typed in the forms below for as long as it is mounted. */
export function KeptFieldsScope({ children }: { children: ReactNode }) {
  const [fields] = useState<KeptFields>(() => ({ values: new Map() }));
  return <KeptFieldsContext.Provider value={fields}>{children}</KeptFieldsContext.Provider>;
}

/** The fields whose text is kept: what the user types, never a choice. */
const kept = (element: Element): element is HTMLInputElement =>
  element instanceof HTMLInputElement &&
  element.name !== '' &&
  ['text', 'password', 'email'].includes(element.type);

const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;

/** The caret of a field, where it has one (an email field has none). */
const caret = (input: HTMLInputElement): { start: number | null; end: number | null } => {
  try {
    return { start: input.selectionStart, end: input.selectionEnd };
  } catch {
    return { start: null, end: null };
  }
};

/**
 * A ref for a sign-in form: as it mounts, its fields get back what was typed
 * in them before, before the browser paints them, and what is typed from
 * then on is kept. A field given back is told so as if it had been typed
 * in, so that the form reacts to it as it would have (a password match).
 * The field being typed in as the form goes keeps the focus and its caret
 * in the form that takes its place, so that typing goes on in it.
 */
export const useKeptFields = (): ((form: HTMLFormElement | null) => (() => void) | void) => {
  const fields = useContext(KeptFieldsContext);
  return useCallback(
    (form: HTMLFormElement | null) => {
      if (!form || !fields) return undefined;
      const inputs = Array.from(form.elements).filter(kept);
      inputs.forEach((input) => {
        const value = fields.values.get(input.name);
        // What a link filled in is kept as what is typed: the address loses it.
        if (value === undefined && input.value) fields.values.set(input.name, input.value);
        if (value === undefined || value === input.value) return;
        setValue?.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const { focus } = fields;
      fields.focus = undefined;
      const focused = focus && inputs.find((input) => input.name === focus.name);
      if (focus && focused && !focused.disabled) {
        focused.focus({ preventScroll: true });
        if (focus.start !== null && focus.end !== null) {
          try {
            focused.setSelectionRange(focus.start, focus.end);
          } catch {
            // A field without a caret.
          }
        }
      }
      const keep = (evt: Event) => {
        if (evt.target instanceof Element && kept(evt.target)) {
          fields.values.set(evt.target.name, evt.target.value);
        }
      };
      form.addEventListener('input', keep);
      return () => {
        form.removeEventListener('input', keep);
        // Still in the page here: the form is taken out after this.
        const active = document.activeElement;
        if (active instanceof Element && kept(active) && form.contains(active)) {
          fields.focus = { name: active.name, ...caret(active) };
        }
      };
    },
    [fields]
  );
};
