// The page of the desktop app's small window, which opens for a question
// asked from the tray menu while the app's window is away
// (src-tauri/src/question_window.rs). It shows that question alone, says how
// high it is, and goes with it: none of the client runs here.
import React, { useEffect, useId, useLayoutEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { invoke } from '@tauri-apps/api/core';
import { OverlayContainerProvider, configClass, varsClass } from 'folds';
import { DesktopExternalLinkManager } from './app/components/DesktopExternalLinkManager';
import { DiracMark } from './app/components/dirac-mark';
import { QuestionBody } from './app/components/app-question/QuestionBody';
import * as css from './app/components/app-question/appQuestion.css';
import { ScreenSizeProvider, useScreenSize } from './app/hooks/useScreenSize';
import {
  answerQuestion,
  questionOnScreen,
  useAppQuestion,
  useToShow,
} from './app/state/appQuestions';
import { UnAuthRouteThemeManager } from './app/pages/ThemeManager';

function SmallWindow() {
  const question = useAppQuestion();
  const toShow = useToShow();
  const id = useId();
  const frame = useRef<HTMLDivElement>(null);
  const shows = !!question;

  useLayoutEffect(() => {
    const { current } = frame;
    if (!shows || !current) return undefined;
    let last = 0;
    const fit = () => {
      const height = Math.ceil(current.getBoundingClientRect().height);
      if (height === last) return;
      last = height;
      invoke('question_window_fits', { height }).catch(() => undefined);
    };
    fit();
    current.focus();
    const observer = new ResizeObserver(fit);
    observer.observe(current);
    return () => observer.disconnect();
  }, [shows]);
  useLayoutEffect(() => {
    if (question && frame.current?.getClientRects().length) questionOnScreen();
  }, [question, toShow]);
  useEffect(() => {
    if (!question) return undefined;
    const onKeyDown = (evt: KeyboardEvent) => {
      if (evt.key !== 'Escape' || evt.defaultPrevented) return;
      answerQuestion(question, false).catch(() => undefined);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [question]);

  if (!question) return null;
  return (
    <div ref={frame} className={css.SmallFrame} role="dialog" aria-labelledby={id} tabIndex={-1}>
      <QuestionBody question={question} titleId={id} mark={<DiracMark size={24} label="Dirac" />} />
    </div>
  );
}

function Page() {
  return (
    <OverlayContainerProvider value={document.getElementById('portalContainer') ?? undefined}>
      <ScreenSizeProvider value={useScreenSize()}>
        <UnAuthRouteThemeManager />
        <DesktopExternalLinkManager />
        <SmallWindow />
      </ScreenSizeProvider>
    </OverlayContainerProvider>
  );
}

document.body.classList.add(configClass, varsClass);
const root = document.getElementById('root');
if (root) createRoot(root).render(<Page />);
