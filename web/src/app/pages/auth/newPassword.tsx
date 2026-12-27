import React, { RefObject, useEffect, useRef, useState } from 'react';
import { color } from 'folds';
import { PasswordInput } from '../../components/password-input';
import { Field, fieldId, goTo } from './formParts';
import * as css from './styles.css';

/** How long the typing rests before two passwords that differ are marked. */
const TYPING_RESTS_MS = 500;

type NewPassword = {
  password: RefObject<HTMLInputElement | null>;
  confirm: RefObject<HTMLInputElement | null>;
  /** The second differs from the first, for as long as the typing rests. */
  differs: boolean;
  /** It was told so as the form was sent. */
  told: boolean;
  onType: () => void;
  /** The password, if both are the same; else says so and goes to the second. */
  agreed: () => string | undefined;
};

/** For a form that sets a password, which is typed twice (`NewPasswordFields`). */
export const useNewPassword = (): NewPassword => {
  const password = useRef<HTMLInputElement>(null);
  const confirm = useRef<HTMLInputElement>(null);
  const [differs, setDiffers] = useState(false);
  const [told, setTold] = useState(false);
  const rest = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(rest.current), []);

  const same = () => password.current?.value === confirm.current?.value;
  const onType = () => {
    window.clearTimeout(rest.current);
    if (same() || !confirm.current?.value) {
      setDiffers(false);
      setTold(false);
    } else rest.current = window.setTimeout(() => setDiffers(!same()), TYPING_RESTS_MS);
  };
  const agreed = () => {
    if (same()) return password.current?.value;
    setDiffers(true);
    setTold(true);
    goTo(confirm.current);
    return undefined;
  };
  return { password, confirm, differs, told, onType, agreed };
};

type NewPasswordFieldsProps = {
  fields: NewPassword;
  label: string;
  disabled: boolean;
  /** What the homeserver has against the password. */
  problem?: string;
};

export function NewPasswordFields({ fields, label, disabled, problem }: NewPasswordFieldsProps) {
  const shared = {
    variant: 'Background',
    size: '500',
    outlined: true,
    autoComplete: 'new-password',
    required: true,
    disabled,
    onChange: fields.onType,
  } as const;
  return (
    <>
      <Field name="passwordInput" label={label} problem={problem}>
        <PasswordInput
          {...shared}
          ref={fields.password}
          className={css.FieldBox}
          id={fieldId('passwordInput')}
          name="passwordInput"
        />
      </Field>
      <Field
        name="confirmPasswordInput"
        label="Confirm Password"
        problem={fields.told ? 'The passwords do not match.' : undefined}
      >
        <PasswordInput
          {...shared}
          ref={fields.confirm}
          className={css.FieldBox}
          id={fieldId('confirmPasswordInput')}
          name="confirmPasswordInput"
          // Its fill is a tint of its text.
          style={fields.differs ? { color: color.Critical.Main } : undefined}
        />
      </Field>
    </>
  );
}
