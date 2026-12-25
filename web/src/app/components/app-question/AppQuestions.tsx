import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Dialog, Overlay, OverlayBackdrop, Spinner, Text } from 'folds';
import {
  answerQuestion,
  questionOnScreen,
  useAppQuestion,
  useToShow,
} from '../../state/appQuestions';
import { AppRestart, useAppRestart } from '../../state/appRestart';
import { followUpdateInstall } from '../../utils/desktop';
import { Act } from '../act';
import { DialogTrap } from '../DialogTrap';
import { OverlayCenter } from '../OverlayCenter';
import { QuestionBody } from './QuestionBody';
import * as css from './appQuestion.css';

/** Whether the app takes no submissions while it installs an update. */
const useInstalling = (): boolean => {
  const [installing, setInstalling] = useState(false);
  useEffect(
    () =>
      followUpdateInstall((now) => {
        if (now && document.activeElement instanceof HTMLElement) document.activeElement.blur();
        setInstalling(now);
      }),
    []
  );
  return installing;
};

function Question() {
  const question = useAppQuestion();
  const toShow = useToShow();
  const id = useId();
  const latest = useRef(question);
  latest.current = question;
  const frame = useRef<HTMLDivElement>(null);
  // Said once it is there to see: without that word the app asks in a box
  // of the system's.
  useLayoutEffect(() => {
    if (question && frame.current?.getClientRects().length) questionOnScreen();
  }, [question, toShow]);
  if (!question) return null;
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <DialogTrap
          // Neither button: a key pressed for something else answers nothing.
          startAtFrame
          letsWritingGoOn={!question.enter}
          focusTrapOptions={{
            clickOutsideDeactivates: false,
            escapeDeactivates: (evt) => {
              evt.stopPropagation();
              if (latest.current) answerQuestion(latest.current, false).catch(() => undefined);
              return false;
            },
          }}
        >
          <Dialog
            ref={frame}
            className={css.Frame}
            variant="Surface"
            role="dialog"
            aria-modal
            aria-labelledby={id}
          >
            <QuestionBody question={question} titleId={id} />
          </Dialog>
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}

const WORDS: Record<AppRestart, string> = {
  installing: 'Installing update…',
  restarting: 'Dirac is restarting…',
  late: 'Dirac has not come back',
};

/** While the app ends to come back: nothing is submitted, and nothing on the screen is lost. */
function Restarting({ stage }: { stage: AppRestart }) {
  const id = useId();
  const [closed, setClosed] = useState(false);
  const late = stage === 'late';
  useEffect(() => {
    if (!late) setClosed(false);
  }, [late]);
  if (closed && late) return null;
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <DialogTrap focusTrapOptions={{ clickOutsideDeactivates: false, escapeDeactivates: false }}>
          <Dialog
            className={css.Frame}
            variant="Surface"
            role="alertdialog"
            aria-busy={!late}
            aria-labelledby={id}
          >
            <div className={css.Body} data-testid="app-restart" data-stage={stage}>
              <div className={css.Head}>
                {!late && <Spinner size="200" variant="Secondary" />}
                <Text as="h2" id={id} size="H4" className={css.Title}>
                  {WORDS[stage]}
                </Text>
              </div>
              {late && (
                <>
                  <Text size="T300">
                    Start Dirac on this computer. This tab will reconnect automatically and keep
                    what you typed.
                  </Text>
                  <div className={css.Acts}>
                    <Act onClick={() => setClosed(true)}>Close</Act>
                  </div>
                </>
              )}
            </div>
          </Dialog>
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}

/**
 * What the desktop app asks in this view, and what the view says while the
 * app installs an update or restarts. A question comes first: the app asks
 * one about a message that would be lost while it holds submissions.
 */
export function AppQuestions() {
  const question = useAppQuestion();
  const installing = useInstalling();
  const restart = useAppRestart();
  const stage = restart ?? (installing ? 'installing' : undefined);
  if (stage && (!question || question.kind === 'busy' || restart === 'late')) {
    return <Restarting stage={stage} />;
  }
  return <Question />;
}
