import React, { KeyboardEvent, useId, useLayoutEffect, useRef } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Chip, Menu, Scroll, Text } from 'folds';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { stopPropagation } from '../../../utils/keyboard';
import type { Column } from './pickMoment';
import * as css from './jumpToTime.css';

const SIDEWAYS: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1 };

/**
 * Left and Right go to the column beside, to what is chosen there. Up and Down
 * are the focus trap's.
 */
const onSideways = (evt: KeyboardEvent<HTMLElement>) => {
  const step = SIDEWAYS[evt.key];
  if (!step || evt.altKey || evt.ctrlKey || evt.metaKey) return;
  const columns = Array.from(evt.currentTarget.querySelectorAll<HTMLElement>('[role="group"]'));
  const at = columns.findIndex((column) => column.contains(evt.target as Node));
  if (at === -1) return;
  evt.preventDefault();
  const next = columns[(at + step + columns.length) % columns.length];
  const open = 'button:not(:disabled)';
  const goal =
    next.querySelector<HTMLElement>(`${open}[aria-pressed="true"]`) ??
    next.querySelector<HTMLElement>(open);
  goal?.focus();
};

function PickerColumn({ name, choices, onPick }: Column & { onPick: (moment: number) => void }) {
  const id = useId();
  const scrollRef = useRef<HTMLDivElement>(null);
  const chosenRef = useRef<HTMLButtonElement>(null);

  // It opens with what is chosen in the middle, and then stays where one scrolls it.
  useLayoutEffect(() => {
    const box = scrollRef.current;
    if (!box || !chosenRef.current) return;
    const [around, chosen] = [box, chosenRef.current].map((one) => one.getBoundingClientRect());
    box.scrollTop += chosen.top + chosen.height / 2 - (around.top + around.height / 2);
  }, []);

  return (
    <div role="group" aria-labelledby={id} className={css.Column}>
      <Text id={id} size="L400" className={css.Heading}>
        {name}
      </Text>
      <div className={css.Sunken}>
        <Scroll
          ref={scrollRef}
          className={css.Scroller}
          variant="Background"
          size="300"
          hideTrack
          visibility="Hover"
        >
          <div className={css.Choices}>
            {choices.map(({ label, chosen, open, moment }) => (
              <Chip
                key={label}
                ref={chosen ? chosenRef : undefined}
                type="button"
                size="500"
                variant="Primary"
                fill="None"
                radii="300"
                aria-pressed={chosen}
                disabled={!open}
                onClick={() => onPick(moment())}
              >
                <Text size="T300">{label}</Text>
              </Chip>
            ))}
          </div>
        </Scroll>
      </div>
    </div>
  );
}

/** Columns to pick from, over the control that opened them. It stays open until it is left. */
export function MomentPicker({
  columns,
  onPick,
  onClose,
}: {
  columns: Column[];
  onPick: (moment: number) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  /** From the control that opened it every arrow leads into it. */
  const enters = (evt: globalThis.KeyboardEvent) => !ref.current?.contains(evt.target as Node);
  return (
    <FocusTrap
      focusTrapOptions={{
        initialFocus: false,
        onDeactivate: onClose,
        clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
        allowOutsideClick: drawerAwareAllowOutsideClick,
        escapeDeactivates: stopPropagation,
        isKeyForward: (evt: globalThis.KeyboardEvent) =>
          evt.key === 'ArrowDown' ||
          (evt.key === 'Tab' && !evt.shiftKey) ||
          (evt.key === 'ArrowRight' && enters(evt)),
        isKeyBackward: (evt: globalThis.KeyboardEvent) =>
          evt.key === 'ArrowUp' ||
          (evt.key === 'Tab' && evt.shiftKey) ||
          (evt.key === 'ArrowLeft' && enters(evt)),
      }}
    >
      <Menu ref={ref} onKeyDown={onSideways}>
        <div className={css.Picker}>
          {columns.map((column) => (
            <PickerColumn key={column.name} {...column} onPick={onPick} />
          ))}
        </div>
      </Menu>
    </FocusTrap>
  );
}
