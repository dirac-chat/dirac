import React, { ComponentProps, ReactNode } from 'react';
import { Box, Button, Icon, Icons, Input, Line, Spinner, Text, color } from 'folds';
import { mobileOrTablet } from '../../utils/user-agent';
import * as css from './styles.css';

/** What the browser is told about a field that takes a name, not words. */
export const AS_TYPED = {
  autoCapitalize: 'none',
  autoCorrect: 'off',
  spellCheck: false,
} as const;

/** The ID of a field, by which its label names it. */
export const fieldId = (name: string): string => `auth-${name}`;

/** Why something did not go through, under the field it is about or above the button. */
export function Problem({ children }: { children: ReactNode }) {
  return (
    <Box role="alert" alignItems="Center" gap="100" style={{ color: color.Critical.OnContainer }}>
      <Icon size="50" filled src={Icons.Warning} />
      <Text size="T200">
        <b>{children}</b>
      </Text>
    </Box>
  );
}

type FieldProps = {
  name: string;
  label: string;
  /** At the other end of the label's line. */
  beside?: ReactNode;
  problem?: string;
  /** What is said of the text in it, read out as it comes: null for nothing now. */
  note?: ReactNode;
  /** The control itself, with the field's ID (`fieldId`). */
  children: ReactNode;
};

/** A field of a sign-in form: its label, the control, and what is wrong with it. */
export function Field({ name, label, beside, problem, note, children }: FieldProps) {
  const title = (
    <Text as="label" size="L400" htmlFor={fieldId(name)}>
      {label}
    </Text>
  );
  return (
    <Box direction="Column" gap="100">
      {beside ? (
        <Box alignItems="Center" justifyContent="SpaceBetween">
          {title}
          {beside}
        </Box>
      ) : (
        title
      )}
      {children}
      {/* There before its words are, or they would not be read out; it takes no room. */}
      {note !== undefined && (
        <div aria-live="polite" style={{ display: 'contents' }}>
          {note}
        </div>
      )}
      {problem && <Problem>{problem}</Problem>}
    </Box>
  );
}

type TextFieldProps = Omit<FieldProps, 'children' | 'beside'> &
  Omit<ComponentProps<typeof Input>, 'name' | 'id' | 'size' | 'variant' | 'outlined'>;

/** A `Field` whose control is one line of text. */
export function TextField({ name, label, problem, note, ...input }: TextFieldProps) {
  return (
    <Field name={name} label={label} problem={problem} note={note}>
      <Input
        {...input}
        className={css.FieldBox}
        id={fieldId(name)}
        name={name}
        variant="Background"
        size="500"
        outlined
      />
    </Field>
  );
}

type SubmitProps = {
  children: ReactNode;
  disabled: boolean;
  /** What was sent is on its way, which the button shows. */
  busy?: boolean;
};

export function Submit({ children, disabled, busy = false }: SubmitProps) {
  return (
    <Button
      className={css.Submit}
      type="submit"
      variant="Primary"
      size="500"
      disabled={disabled}
      aria-busy={busy || undefined}
      before={busy && <Spinner size="200" variant="Primary" fill="Solid" />}
    >
      <Text as="span" size="B500">
        {children}
      </Text>
    </Button>
  );
}

/** Between a form and the other ways to do the same. */
export function Or() {
  const line = <Line style={{ flexGrow: 1, opacity: 0.24 }} variant="Inherit" size="300" />;
  return (
    <Box alignItems="Center" gap="400">
      {line}
      <Text size="L400" priority="400">
        OR
      </Text>
      {line}
    </Box>
  );
}

/** What stands in the place of a form that the homeserver does not offer. */
export function InsteadOfForm({ children, size }: { children: ReactNode; size?: 'T300' }) {
  return (
    <Text size={size} style={{ color: color.Critical.Main }}>
      {children}
    </Text>
  );
}

/**
 * Puts the focus into a field that is to be filled in before the form can be
 * sent.
 */
export const goTo = (field: HTMLInputElement | null | undefined): void => {
  field?.focus();
  if (mobileOrTablet()) field?.scrollIntoView({ block: 'nearest' });
};

/** In the place of signing in and registering: Dirac cannot work with this homeserver. */
export function NoSlidingSync({ server }: { server: string }) {
  return (
    <InsteadOfForm>
      {`${server} doesn’t support simplified sliding sync, which Dirac needs to sign you in.`}
    </InsteadOfForm>
  );
}
