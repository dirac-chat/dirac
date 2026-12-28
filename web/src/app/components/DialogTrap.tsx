import React, {
  ComponentProps,
  ReactElement,
  Ref,
  RefObject,
  cloneElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { FocusTrap } from 'focus-trap-react';
import { stopPropagation } from '../utils/keyboard';
import {
  DIALOG_FRAME_ATTRIBUTE,
  dialogOpened,
  dialogStart,
  focusedBefore,
  inTheMiddleOfWriting,
  letWritingGoOn,
  onLateKey,
  returnPlace,
  writesForDialog,
} from '../utils/dialogFocus';

type FrameProps = { ref?: Ref<HTMLElement> };

export type DialogTrapOptions = NonNullable<ComponentProps<typeof FocusTrap>['focusTrapOptions']>;

/** Whether what the user writes still goes into its field (`letWritingGoOn`). */
const useWritingGoesOn = (lets: boolean, frameRef: RefObject<HTMLElement | null>): boolean => {
  const [goesOn, setGoesOn] = useState(inTheMiddleOfWriting);
  // Who asked for the dialog writes into its field, if it has one.
  useLayoutEffect(() => {
    if (!lets && frameRef.current && writesForDialog(frameRef.current)) setGoesOn(false);
  }, [lets, frameRef]);
  useEffect(() => (goesOn ? letWritingGoOn(() => setGoesOn(false)) : undefined), [goesOn]);
  return goesOn;
};

type DialogTrapProps = {
  /** Closes the dialog: on Escape and on a press beside it. */
  requestClose?: () => void;
  /**
   * The dialog itself takes the focus, whatever fields it has: for one that
   * is not opened to fill something in, such as Settings or a viewer.
   */
  startAtFrame?: boolean;
  /**
   * For one that opens by itself and cannot wait: what the user is writing
   * goes on into its field, and the dialog takes the focus at the first pause.
   */
  letsWritingGoOn?: boolean;
  paused?: boolean;
  focusTrapOptions?: DialogTrapOptions;
  /** The dialog's frame. */
  children: ReactElement;
};

/**
 * Keeps the focus in a dialog. Every dialog uses it, never a `FocusTrap` of
 * its own: the dialog takes the focus as it opens (`dialogStart`) and gives it
 * back to where the user was as it closes (`returnPlace`).
 */
export function DialogTrap({
  requestClose,
  startAtFrame = false,
  letsWritingGoOn = false,
  paused,
  focusTrapOptions,
  children,
}: DialogTrapProps) {
  const frameRef = useRef<HTMLElement | null>(null);
  const beforeRef = useRef<Element | null | undefined>(undefined);
  if (beforeRef.current === undefined) beforeRef.current = focusedBefore();

  useLayoutEffect(
    () =>
      frameRef.current ? dialogOpened(frameRef.current, beforeRef.current ?? null) : undefined,
    []
  );

  const writingGoesOn = useWritingGoesOn(letsWritingGoOn, frameRef);

  // What was written before the dialog took the focus can be told only now.
  const [hearsLateKeys, setHearsLateKeys] = useState(false);
  useEffect(() => {
    if (hearsLateKeys) return letWritingGoOn(() => setHearsLateKeys(false));
    const frame = frameRef.current;
    if (!frame) return undefined;
    return onLateKey(frame, (field) => {
      // The trap has to let go before the key acts.
      flushSync(() => setHearsLateKeys(true));
      field.focus({ preventScroll: true });
    });
  }, [hearsLateKeys]);

  const ownReturn = focusTrapOptions?.setReturnFocus;
  const { ref } = (children as ReactElement<FrameProps>).props;
  return (
    <FocusTrap
      active={!writingGoesOn}
      paused={paused || hearsLateKeys}
      focusTrapOptions={{
        onDeactivate: requestClose,
        clickOutsideDeactivates: true,
        escapeDeactivates: stopPropagation,
        initialFocus: () =>
          frameRef.current ? dialogStart(frameRef.current, startAtFrame) : false,
        // A dialog can have nothing to tab to, as while it loads.
        fallbackFocus: () => frameRef.current ?? document.body,
        setReturnFocus: () => returnPlace(frameRef.current, beforeRef.current ?? null) ?? false,
        ...focusTrapOptions,
        ...(typeof ownReturn === 'function' && {
          setReturnFocus: () => ownReturn((beforeRef.current ?? document.body) as HTMLElement),
        }),
      }}
    >
      {cloneElement(children as ReactElement<FrameProps>, {
        ref: (element: HTMLElement | null) => {
          if (element) {
            frameRef.current = element;
            // On the element itself: a frame can be a component that takes no
            // attributes. With the tab index it can hold the focus.
            element.setAttribute(DIALOG_FRAME_ATTRIBUTE, '');
            if (!element.hasAttribute('tabindex')) element.setAttribute('tabindex', '-1');
          }
          if (typeof ref === 'function') ref(element);
          else if (ref) ref.current = element;
        },
      })}
    </FocusTrap>
  );
}
