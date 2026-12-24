import React, { ReactNode, useEffect, useRef, useState } from 'react';
import { ProgressBar, Spinner, Text } from 'folds';
import { AppQuestion, answerQuestion } from '../../state/appQuestions';
import { Act } from '../act';
import { Announced } from '../Announced';
import { ReleaseNotes } from './ReleaseNotes';
import * as css from './appQuestion.css';

/** What the app asks or tells, and its buttons. */
export function QuestionBody({
  question,
  titleId,
  mark,
}: {
  question: AppQuestion;
  titleId: string;
  /** Before the title, where nothing else says whose words these are. */
  mark?: ReactNode;
}) {
  const { id, rev, kind, title, text, notes, yes, also, no, progress, answered } = question;
  const [pressed, setPressed] = useState(false);
  useEffect(() => setPressed(false), [id, rev]);
  const answer = (say: boolean, other = false) => {
    if (say) setPressed(true);
    answerQuestion(question, say, other).then(
      (taken) => taken || setPressed(false),
      () => setPressed(false)
    );
  };
  const enters = !!question.enter && !!yes;
  const latest = useRef(answer);
  latest.current = answer;
  useEffect(() => {
    if (!enters) return undefined;
    const onKeyDown = (evt: KeyboardEvent) => {
      if (evt.key !== 'Enter' || evt.repeat || evt.defaultPrevented) return;
      // On a button or a link it presses that one.
      if (document.activeElement?.closest('button, a')) return;
      evt.preventDefault();
      latest.current(true);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [enters]);
  const measured = progress !== null;
  return (
    <div className={css.Body} data-testid="app-question" data-kind={kind}>
      <div className={css.Head} data-tauri-drag-region>
        {kind === 'busy' && !measured ? <Spinner size="200" variant="Secondary" /> : mark}
        <Announced>
          <Text as="h2" id={titleId} size="H4" className={css.Title}>
            {title}
          </Text>
        </Announced>
      </div>
      {text && (
        <Text size="T300" className={css.Words}>
          {text}
        </Text>
      )}
      {notes && <ReleaseNotes notes={notes} />}
      {measured && (
        <ProgressBar
          variant="Primary"
          size="300"
          min={0}
          max={1}
          value={progress}
          aria-labelledby={titleId}
        />
      )}
      <div className={css.Acts}>
        <Act disabled={answered || pressed} onClick={() => answer(false)}>
          {no}
        </Act>
        {also && (
          <Act disabled={answered || pressed} onClick={() => answer(false, true)}>
            {also}
          </Act>
        )}
        {yes && (
          <Act
            tone={kind === 'warning' ? 'Critical' : 'Primary'}
            busy={answered || pressed}
            onClick={() => answer(true)}
          >
            {yes}
          </Act>
        )}
      </div>
    </div>
  );
}
