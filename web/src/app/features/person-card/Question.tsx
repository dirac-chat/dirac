import React, { FormEvent, ReactNode, useEffect, useId, useRef, useState } from 'react';
import { Input, Text } from 'folds';
import { Act } from '../../components/act';
import { ACT } from '../../hooks/useMeantPress';
import { useDoing } from './useDoing';
import * as css from './card.css';

/**
 * Asks on the card before something is done that others see or that cannot
 * be taken back. Enter in the field answers it like its button.
 */
export function Question({
  title,
  children,
  reason,
  act,
  tone = 'Critical',
  why,
  onAnswer,
  onClose,
}: {
  title: ReactNode;
  /** What one could not know and has to, if anything. */
  children?: ReactNode;
  /** Whether a reason is asked for, and must be given. */
  reason?: 'optional' | 'required';
  act: string;
  tone?: 'Primary' | 'Critical';
  /** Why it failed, in words. */
  why?: (error: unknown) => string;
  onAnswer: (reason: string | undefined) => Promise<unknown>;
  onClose: (done: boolean) => void;
}) {
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState('');
  const { busy, problem, run } = useDoing();

  // Neither button is chosen for the user: a second Enter by mistake does nothing.
  useEffect(() => (field.current ?? form.current)?.focus(), []);

  const answer = async (evt: FormEvent) => {
    evt.preventDefault();
    const given = typed.trim() || undefined;
    if (reason === 'required' && !given) {
      field.current?.focus();
      return;
    }
    if (await run(() => onAnswer(given), why)) onClose(true);
  };
  return (
    <form
      ref={form}
      className={css.Question}
      aria-labelledby={id}
      tabIndex={-1}
      onSubmit={answer}
      data-testid="profile-question"
    >
      <h3 id={id} className={css.QuestionTitle}>
        {title}
      </h3>
      {children && <Text size="T300">{children}</Text>}
      {reason && (
        <Input
          ref={field}
          variant="Secondary"
          size="400"
          radii="400"
          aria-label="Reason"
          placeholder={reason === 'optional' ? 'Reason (optional)' : 'Reason'}
          autoComplete="off"
          value={typed}
          readOnly={busy}
          onChange={(evt: React.ChangeEvent<HTMLInputElement>) => setTyped(evt.target.value)}
        />
      )}
      {problem && (
        <Text size="T200" className={css.QuestionProblem} role="alert">
          {problem}
        </Text>
      )}
      <div className={css.QuestionActs}>
        <Act onClick={() => onClose(false)}>Cancel</Act>
        <span {...ACT} style={{ display: 'contents' }}>
          <Act tone={tone} submit busy={busy}>
            {act}
          </Act>
        </span>
      </div>
    </form>
  );
}
