import React, {
  KeyboardEvent,
  ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { FocusTrap } from 'focus-trap-react';
import {
  Box,
  Button,
  Icon,
  IconButton,
  IconSrc,
  Icons,
  Input,
  Menu,
  MenuItem,
  RectCords,
  Scroll,
  Spinner,
  Text,
  TextArea,
  config,
  toRem,
} from 'folds';
import { BUTTON, BUTTON_TEXT, RoleDot } from '../../components/act';
import { PopOut } from '../../components/popout';
import { focusLost } from '../../utils/dom';
import { markSaved, stopPropagation } from '../../utils/keyboard';
import { useEditable } from './editable';
import { useDraft } from './room/drafts';
import * as css from './controls.css';

export { Act, RoleDot } from '../../components/act';

export type Option<T extends string = string> = {
  value: T;
  label: string;
  note?: string;
  /** A color shown before it, as a role's. */
  dot?: string;
};

const labelOf = <T extends string>(options: Option<T>[], value: T) =>
  options.find((option) => option.value === value)?.label ?? value;

export function PlainValue({ children }: { children: ReactNode }) {
  return (
    <Text as="span" size="T300" className={css.Plain}>
      {children}
    </Text>
  );
}

const STEPS: Record<string, number> = {
  ArrowRight: 1,
  ArrowDown: 1,
  ArrowLeft: -1,
  ArrowUp: -1,
};

/** The arrow keys move through a group of choices and choose, as in any radio group. */
const onRadioKeys = (evt: KeyboardEvent<HTMLElement>) => {
  const step = STEPS[evt.key];
  if (!step || evt.altKey || evt.ctrlKey || evt.metaKey) return;
  const radios = Array.from(
    evt.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]:not(:disabled)')
  );
  const at = radios.indexOf(document.activeElement as HTMLElement);
  if (at < 0) return;
  evt.preventDefault();
  const next = radios[(at + step + radios.length) % radios.length];
  next.focus();
  next.click();
};

/** Choices of which one holds: the arrow keys move through them. */
export function RadioGroup({
  label,
  describedBy,
  className,
  children,
}: {
  label: string;
  describedBy?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      role="radiogroup"
      tabIndex={-1}
      aria-label={label}
      aria-describedby={describedBy}
      className={className}
      onKeyDown={onRadioKeys}
    >
      {children}
    </div>
  );
}

/** One stop of the Tab key for a whole group: the choice made, or its first. */
export const radioTab = (checked: boolean, noneChecked = false, index = 0): 0 | -1 =>
  checked || (noneChecked && index === 0) ? 0 : -1;

/** Two to four choices side by side. */
export function Segments<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: Option<T>[];
  onChange: (value: T) => void;
}) {
  const editable = useEditable();
  if (!editable) return <PlainValue>{labelOf(options, value)}</PlainValue>;
  const none = !options.some((option) => option.value === value);
  return (
    <RadioGroup label={label} className={css.Segments}>
      {options.map((option, index) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          tabIndex={radioTab(option.value === value, none, index)}
          className={css.Segment}
          onClick={() => option.value !== value && onChange(option.value)}
        >
          <Text as="span" size="T300" style={{ fontWeight: config.fontWeight.W500 }}>
            {option.label}
          </Text>
        </button>
      ))}
    </RadioGroup>
  );
}

/** A button that shows what is chosen and opens a menu under it; a sheet on a phone. */
export function Opens({
  label,
  shown,
  dot,
  disabled,
  minWidth = 180,
  children,
}: {
  label: string;
  shown: string;
  dot?: string;
  disabled?: boolean;
  minWidth?: number;
  children: (close: () => void) => ReactNode;
}) {
  const [cords, setCords] = useState<RectCords>();
  const close = () => setCords(undefined);
  return (
    <>
      <Button
        {...BUTTON}
        type="button"
        variant="Secondary"
        fill="Soft"
        disabled={disabled}
        aria-label={`${label}: ${shown}`}
        aria-haspopup="menu"
        aria-expanded={!!cords}
        before={dot ? <RoleDot of={dot} /> : undefined}
        after={<Icon size="50" src={Icons.ChevronBottom} />}
        onClick={(evt) => setCords(evt.currentTarget.getBoundingClientRect())}
      >
        <Text size={BUTTON_TEXT} truncate>
          {shown}
        </Text>
      </Button>
      <PopOut
        anchor={cords}
        offset={5}
        position="Bottom"
        align="End"
        content={
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              onDeactivate: close,
              clickOutsideDeactivates: true,
              escapeDeactivates: stopPropagation,
              isKeyForward: (evt: globalThis.KeyboardEvent) => evt.key === 'ArrowDown',
              isKeyBackward: (evt: globalThis.KeyboardEvent) => evt.key === 'ArrowUp',
            }}
          >
            <Menu
              role="menu"
              aria-label={label}
              style={{ minWidth: toRem(minWidth), maxWidth: toRem(320) }}
            >
              {children(close)}
            </Menu>
          </FocusTrap>
        }
      />
    </>
  );
}

export function Choice({
  option,
  chosen,
  onChoose,
}: {
  option: Option;
  chosen: boolean;
  onChoose: () => void;
}) {
  return (
    <MenuItem
      size={option.note ? undefined : '300'}
      variant="Surface"
      radii="300"
      role="menuitemradio"
      aria-checked={chosen}
      style={option.note ? { height: 'auto', padding: `${toRem(6)} ${toRem(8)}` } : undefined}
      before={option.dot ? <RoleDot of={option.dot} /> : undefined}
      after={chosen ? <Icon size="100" src={Icons.Check} /> : undefined}
      onClick={onChoose}
    >
      <Box grow="Yes" direction="Column">
        <Text as="span" size="T300">
          {option.label}
        </Text>
        {option.note && (
          <Text as="span" size="T200" priority="300">
            {option.note}
          </Text>
        )}
      </Box>
    </MenuItem>
  );
}

type PickProps<T extends string> = {
  label: string;
  value: T;
  options: Option<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
  /** What the button shows when the value is none of the choices. */
  shown?: string;
};

/** More choices than fit side by side. */
export function Pick<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
  shown,
}: PickProps<T>) {
  const editable = useEditable();
  const now = options.find((option) => option.value === value);
  const words = shown ?? now?.label ?? value;
  if (!editable) {
    return (
      <Box alignItems="Center" gap="200">
        <RoleDot of={now?.dot} />
        <PlainValue>{words}</PlainValue>
      </Box>
    );
  }
  return (
    <Opens label={label} shown={words} dot={now?.dot} disabled={disabled}>
      {(close) => (
        <Box direction="Column" style={{ padding: config.space.S100 }}>
          {options.map((option) => (
            <Choice
              key={option.value}
              option={option}
              chosen={option.value === value}
              onChoose={() => {
                close();
                onChange(option.value);
              }}
            />
          ))}
        </Box>
      )}
    </Opens>
  );
}

/** A choice from a list too long to read through: it is typed for. */
export function PickFromMany<T extends string>({
  label,
  value,
  options,
  onChange,
  shown,
  placeholder,
  find,
}: Omit<PickProps<T>, 'disabled'> & {
  placeholder: string;
  /** Whether an option is one of those the typed words ask for. */
  find: (option: Option<T>, query: string) => boolean;
}) {
  const [query, setQuery] = useState('');
  const found = useMemo(
    () => (query.trim() ? options.filter((option) => find(option, query)) : options),
    [options, query, find]
  );
  const chosen = useRef<HTMLDivElement>(null);
  const choose = (next: T, close: () => void) => {
    close();
    setQuery('');
    onChange(next);
  };
  return (
    <Opens label={label} shown={shown ?? labelOf(options, value)} minWidth={280}>
      {(close) => (
        <Box direction="Column">
          <div className={css.ManyFind}>
            <Input
              autoFocus
              size="300"
              radii="300"
              variant="SurfaceVariant"
              value={query}
              placeholder={placeholder}
              aria-label={placeholder}
              before={<Icon size="50" src={Icons.Search} />}
              onChange={(evt: React.ChangeEvent<HTMLInputElement>) => setQuery(evt.target.value)}
              onKeyDown={(evt) => {
                if (evt.key === 'Enter' && query.trim() && found[0]) choose(found[0].value, close);
              }}
            />
          </div>
          <Scroll
            size="300"
            hideTrack
            style={{ maxHeight: toRem(320) }}
            ref={(node) => {
              // The one chosen is in view when the list opens.
              if (node && chosen.current) {
                node.scrollTo({ top: chosen.current.offsetTop - node.clientHeight / 2 });
                chosen.current = null;
              }
            }}
          >
            <Box direction="Column" style={{ padding: config.space.S100 }}>
              {found.map((option) => (
                <div key={option.value} ref={option.value === value ? chosen : undefined}>
                  <Choice
                    option={option}
                    chosen={option.value === value}
                    onChoose={() => choose(option.value, close)}
                  />
                </div>
              ))}
              {found.length === 0 && (
                <Text size="T300" priority="300" style={{ padding: config.space.S200 }}>
                  Nothing is called that.
                </Text>
              )}
            </Box>
          </Scroll>
        </Box>
      )}
    </Opens>
  );
}

/** A value that goes up and down by steps. */
export function Stepper({
  label,
  shown,
  less,
  more,
}: {
  label: string;
  shown: string;
  /** Absent at the lowest step. */
  less?: () => void;
  /** Absent at the highest step. */
  more?: () => void;
}) {
  // A button at its end keeps the focus: `disabled` would drop it.
  const button = (name: string, icon: IconSrc, act?: () => void) => (
    <button
      type="button"
      className={css.Step}
      aria-disabled={!act}
      aria-label={`${label}: ${name}`}
      onClick={act}
    >
      <Icon src={icon} size="50" />
    </button>
  );
  return (
    <div className={css.Stepper} role="group" aria-label={label}>
      {button('less', Icons.Minus, less)}
      <Text as="span" size="T300" className={css.StepValue} aria-live="polite">
        {shown}
      </Text>
      {button('more', Icons.Plus, more)}
    </div>
  );
}

/** One of several things that can hold side by side. */
export function Flag({
  on,
  icon,
  label,
  busy,
  children,
  onChange,
}: {
  on: boolean;
  icon: IconSrc;
  /** Its name for a screen reader, with what it is about. */
  label: string;
  busy?: boolean;
  children: ReactNode;
  onChange: (on: boolean) => void;
}) {
  return (
    <button
      type="button"
      className={css.Flag}
      aria-pressed={on}
      aria-label={label}
      aria-disabled={busy || undefined}
      onClick={() => !busy && onChange(!on)}
    >
      <Icon src={icon} size="50" filled={on} />
      <Text as="span" size={BUTTON_TEXT}>
        {children}
      </Text>
    </button>
  );
}

/** Text that belongs to more that is saved together: every letter goes to `onChange`. */
export function TextField({
  label,
  value,
  placeholder,
  note,
  problem,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  placeholder?: string;
  note?: ReactNode;
  /** Why what is typed does not do. */
  problem?: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const editable = useEditable();
  const noteId = useId();
  if (!editable) return <PlainValue>{value || placeholder}</PlainValue>;
  return (
    <div className={css.TextValue}>
      <div className={css.Field}>
        <Input
          variant="Secondary"
          size="400"
          radii="400"
          aria-label={label}
          aria-describedby={note || problem ? noteId : undefined}
          aria-invalid={!!problem || undefined}
          autoCapitalize="off"
          autoComplete="off"
          spellCheck={false}
          placeholder={placeholder}
          value={value}
          readOnly={disabled}
          onChange={(evt: React.ChangeEvent<HTMLInputElement>) => onChange(evt.target.value)}
        />
      </div>
      {(note || problem) && (
        <Text
          id={noteId}
          size="T200"
          priority={problem ? undefined : '300'}
          className={problem ? css.Problem : css.TextNote}
          role={problem ? 'alert' : undefined}
        >
          {problem ?? note}
        </Text>
      )}
    </div>
  );
}

/**
 * Text that is kept once the user says so: Save shows while it differs from
 * what is kept, with a cross that puts that back; Enter saves too.
 */
export function TextValue({
  label,
  value,
  placeholder,
  save = 'Save',
  note,
  problem,
  busy,
  lines,
  draft,
  onSave,
  onChange,
}: {
  label: string;
  /** What is kept now. */
  value: string;
  placeholder?: string;
  save?: string;
  note?: ReactNode;
  /** Why the last save, or what is typed, does not do. */
  problem?: string;
  busy?: boolean;
  /** Text of several lines, over the whole width; Enter begins a new one. */
  lines?: number;
  /** What it is the text of: under this it outlives the page while it is not saved. */
  draft?: string;
  /** Settles to whether it was saved, where that is known. */
  onSave: (value: string) => unknown;
  onChange?: (value: string) => void;
}) {
  const editable = useEditable();
  const own = useState<string>();
  const outliving = useDraft<string>(draft ?? '');
  const [typed, setTyped] = draft === undefined ? own : outliving;
  // What was saved from here shows until what is kept has changed.
  const [saved, setSaved] = useState<{ text: string; over: string }>();
  const latest = useRef(value);
  useLayoutEffect(() => {
    latest.current = value;
    setSaved(undefined);
  }, [value]);
  const kept = saved?.over === value ? saved.text : value;
  const before = useRef(kept);
  const noteId = useId();
  const typing = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const last = before.current;
    before.current = kept;
    // What is kept now is no typed text any more, as in an untouched field.
    if (last !== kept) {
      setTyped((now) => (now !== undefined && [last, kept].includes(now.trim()) ? undefined : now));
    }
  }, [kept, setTyped]);
  const shown = typed ?? kept;
  // What is kept may have a space at its end, which nobody typed here.
  const changed = typed !== undefined && typed.trim() !== kept;
  // What is kept is nothing that Escape could lose, also what arrives later.
  useEffect(() => {
    if (!changed) markSaved(typing.current);
  }, [changed, kept]);
  // Save goes once it is saved: the keyboard goes back to the text. Not a
  // finger, for which the text would bring up its keys again.
  const saveByKey = useRef(false);
  useLayoutEffect(() => {
    if (changed || !saveByKey.current) return;
    saveByKey.current = false;
    if (focusLost()) typing.current?.focus({ preventScroll: true });
  }, [changed]);
  if (!editable) return <PlainValue>{kept || placeholder}</PlainValue>;
  const type = (next: string | undefined) => {
    setTyped(next === kept ? undefined : next);
    onChange?.(next ?? kept);
  };
  const keep = async (next: string) => {
    if ((await onSave(next)) !== true) return;
    // No draft any more, also where the page is left before what is kept says so.
    setTyped((now) => (now?.trim() === next ? undefined : now));
    if (latest.current === value) setSaved({ text: next, over: value });
  };
  const ref = (field: HTMLInputElement | HTMLTextAreaElement | null) => {
    typing.current = field;
  };
  const putBack = changed && !busy && (
    <IconButton
      type="button"
      size="300"
      radii="300"
      variant="Secondary"
      fill="None"
      aria-label={`${label}: undo what you typed`}
      onClick={() => {
        type(undefined);
        typing.current?.focus();
      }}
    >
      <Icon src={Icons.Cross} size="50" />
    </IconButton>
  );
  const field = {
    ref,
    variant: 'Secondary',
    radii: '400',
    'aria-label': label,
    'aria-describedby': note || problem ? noteId : undefined,
    'aria-invalid': !!problem || undefined,
    placeholder,
    value: shown,
    readOnly: busy,
  } as const;
  return (
    <form
      className={css.TextValue}
      onSubmit={(evt) => {
        evt.preventDefault();
        if (changed && !busy) keep(shown.trim());
      }}
    >
      <div className={lines ? css.Lines : css.Field}>
        {lines ? (
          <TextArea
            {...field}
            rows={lines}
            onChange={(evt: React.ChangeEvent<HTMLTextAreaElement>) => type(evt.target.value)}
          />
        ) : (
          <Input
            {...field}
            size="400"
            autoCapitalize="off"
            autoComplete="off"
            spellCheck={false}
            after={putBack || undefined}
            onChange={(evt: React.ChangeEvent<HTMLInputElement>) => type(evt.target.value)}
          />
        )}
      </div>
      {lines && putBack}
      {changed && (
        <Button
          type="submit"
          size="400"
          radii="400"
          variant="Primary"
          aria-disabled={busy}
          onClick={(evt) => {
            saveByKey.current = evt.currentTarget.matches(':focus-visible');
          }}
        >
          {busy && <Spinner size="200" variant="Primary" fill="Solid" />}
          <Text size="B400">{save}</Text>
        </Button>
      )}
      {(note || problem) && (
        <Text
          id={noteId}
          size="T200"
          priority={problem ? undefined : '300'}
          className={problem ? css.Problem : css.TextNote}
          role={problem ? 'alert' : undefined}
        >
          {problem ?? note}
        </Text>
      )}
    </form>
  );
}
