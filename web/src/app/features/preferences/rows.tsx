import React, {
  MouseEvent,
  ReactNode,
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
} from 'react';
import classNames from 'classnames';
import { Icon, IconSrc, Icons, Switch, Text, config } from 'folds';
import { touchFocusUi } from '../../utils/touchFocusGuard';
import { SettingId, layerOf, offeredOn, pageInfo, settingInfo } from './catalogue';
import { PlainValue } from './controls';
import { useEditable } from './editable';
import { usePlatform } from './platform';
import * as css from './rows.css';

/** The setting a link or the search led to. */
const FoundContext = createContext<SettingId | undefined>(undefined);
export const FoundProvider = FoundContext.Provider;

const MARKS = {
  device: { icon: Icons.Monitor, words: 'This device only' },
  you: { icon: Icons.User, words: 'All your accounts' },
  sealed: { icon: Icons.ShieldLock, words: 'Encrypted for your devices' },
} satisfies Record<string, { icon: IconSrc; words: string }>;

/** A few words on where something is kept, only where that is not the page's own answer. */
export function Mark({ kind, words }: { kind: keyof typeof MARKS; words?: string }) {
  return (
    <span className={css.Mark}>
      <Icon src={MARKS[kind].icon} size="50" />
      <Text as="span" size="T200">
        {words ?? MARKS[kind].words}
      </Text>
    </span>
  );
}

export function Section({
  title,
  note,
  mark,
  children,
}: {
  title: string;
  note?: ReactNode;
  mark?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section className={css.Section} aria-labelledby={id}>
      <div className={css.SectionHead}>
        <Text as="h2" id={id} size="H5" style={{ fontWeight: config.fontWeight.W600 }}>
          {title}
        </Text>
        {mark}
        {note && (
          <Text className={css.SectionNote} size="T200" priority="300">
            {note}
          </Text>
        )}
      </div>
      <div className={css.SectionRows}>{children}</div>
    </section>
  );
}

const CONTROLS = 'button, input, textarea, [tabindex="0"]';

/**
 * Brings the row that a link or the search led to into view and marks it for
 * a moment; the keyboard goes on from its control.
 */
const useFound = (id?: SettingId) => {
  const found = useContext(FoundContext);
  const ref = useRef<HTMLElement | null>(null);
  const here = id !== undefined && found === id;
  useEffect(() => {
    const row = ref.current;
    if (!here || !row) return;
    row.scrollIntoView({ block: 'center' });
    // On touch a field that takes the focus raises the keyboard.
    if (touchFocusUi()) return;
    const control = row.matches(CONTROLS)
      ? row
      : row.querySelector<HTMLElement>('[role="radio"][tabindex="0"]') ??
        row.querySelector<HTMLElement>(CONTROLS);
    control?.focus({ preventScroll: true });
  }, [here]);
  return { ref, here };
};

type RowProps = {
  /** The setting it shows, whose words it takes from the catalogue. */
  s?: SettingId;
  title?: ReactNode;
  note?: ReactNode;
  before?: ReactNode;
  /** The control at the row's end. */
  children?: ReactNode;
  /** The control needs a line of its own on a phone. */
  below?: boolean;
  /** What belongs under the whole row. */
  under?: ReactNode;
  as?: 'div' | 'label';
  noteId?: string;
  /** Which of several alike it is, for the tests to tell. */
  name?: string;
  /** It says nothing for as long as something else holds. */
  off?: boolean;
};

export function Row({
  s,
  title,
  note,
  before,
  children,
  below,
  under,
  as: As = 'div',
  noteId,
  name,
  off,
}: RowProps) {
  const platform = usePlatform();
  const { ref, here } = useFound(s);
  if (s && !offeredOn(s, platform)) return null;
  const info = s ? settingInfo(s) : undefined;
  const words = note ?? info?.note;
  return (
    <As
      className={css.Row}
      data-setting={s}
      data-row={name}
      data-found={here || undefined}
      data-off={off || undefined}
      ref={ref as React.RefObject<never>}
    >
      {before}
      <div className={css.RowText}>
        <Text as="span" size="T400" className={css.Title}>
          {title ?? info?.title}
        </Text>
        {words && (
          <Text as="span" id={noteId} size="T200" priority="300" className={css.Tight}>
            {words}
          </Text>
        )}
      </div>
      {children && (
        <div className={classNames(css.RowControl, below && css.RowControlBelow)}>{children}</div>
      )}
      {under && <div className={css.RowUnder}>{under}</div>}
    </As>
  );
}

/** A setting's own place without a row's form, for the search to lead to. */
export function Spot({ s, children }: { s: SettingId; children: ReactNode }) {
  const { ref, here } = useFound(s);
  return (
    <div
      ref={ref as React.RefObject<HTMLDivElement>}
      data-setting={s}
      data-found={here || undefined}
      className={css.Spot}
    >
      {children}
    </div>
  );
}

export function Toggle({
  value,
  onChange,
  disabled,
  ...row
}: Omit<RowProps, 'children' | 'as' | 'noteId' | 'off'> & {
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  const editable = useEditable();
  const noteId = useId();
  const info = row.s && settingInfo(row.s);
  const name = typeof row.title === 'string' ? row.title : info?.title;
  const described = !!(row.note ?? info?.note);
  if (!editable) {
    return (
      <Row {...row}>
        <PlainValue>{value ? 'Yes' : 'No'}</PlainValue>
      </Row>
    );
  }
  return (
    <Row {...row} as="label" noteId={noteId} off={disabled}>
      <Switch
        variant="Primary"
        aria-label={name}
        aria-describedby={described ? noteId : undefined}
        value={value}
        disabled={disabled}
        onChange={onChange}
      />
    </Row>
  );
}

/** A row that leads to another page. */
export function LinkRow({
  s,
  title,
  note,
  before,
  shown,
  onClick,
}: {
  s?: SettingId;
  title?: ReactNode;
  note?: ReactNode;
  before?: ReactNode;
  /** What holds there now, in a word. */
  shown?: ReactNode;
  onClick: (evt: MouseEvent<HTMLButtonElement>) => void;
}) {
  const { ref, here } = useFound(s);
  return (
    <button
      type="button"
      className={css.LinkRow}
      data-setting={s}
      data-found={here || undefined}
      ref={ref as React.RefObject<HTMLButtonElement>}
      onClick={onClick}
    >
      {before}
      <span className={css.RowText}>
        <Text as="span" size="T400" className={css.Title}>
          {title ?? (s && settingInfo(s).title)}
        </Text>
        {note && (
          <Text as="span" size="T200" priority="300" className={css.Tight}>
            {note}
          </Text>
        )}
      </span>
      <span className={css.RowControl}>
        {shown && (
          <Text as="span" size="T300" priority="300">
            {shown}
          </Text>
        )}
        <Icon src={Icons.ChevronRight} size="100" />
      </span>
    </button>
  );
}

/** How something stands; without `good`, only a picture of what it is. */
export function StateIcon({ good, icon }: { good?: boolean; icon?: IconSrc }) {
  return (
    <span className={css.State} data-good={good ?? 'none'} aria-hidden>
      <Icon src={icon ?? (good ? Icons.Check : Icons.Warning)} size="100" />
    </span>
  );
}

/** Where a found setting is, in words. */
export const pathOf = (id: SettingId, pageName: string): string => {
  const info = settingInfo(id);
  return info.section === info.title || info.section === pageName
    ? pageName
    : `${pageName} · ${info.section}`;
};

/** A setting of this device on a page that is otherwise not. */
export const onlyHere = (id: SettingId): boolean =>
  layerOf(id) === 'device' && pageInfo(settingInfo(id).page).layer !== 'device';
