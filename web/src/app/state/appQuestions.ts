import { useSyncExternalStore } from 'react';
import { appAnswers, appCommand, appListen, onAppEventsMissed, viewName } from '../host/ways';

/**
 * What the desktop app asks or tells in this view: its window, a browser
 * tab, or the small window of its tray menu (`src-tauri/src/questions.rs`).
 * The app says what is open, in which views; an answer names the words that
 * were on the screen (`rev`), and one answer closes a question everywhere.
 */
export type AppQuestion = {
  id: number;
  rev: number;
  /** Said yes to; what comes of it follows. */
  answered: boolean;
  /** Under way, to be read or answered, or the same about something that failed or would be lost. */
  kind: 'busy' | 'plain' | 'warning';
  title: string;
  text: string | null;
  /** The notes of a release, as its changelog has them. */
  notes: string | null;
  /** The button that says yes; none for what is only to be read. */
  yes: string | null;
  /** A button for something else than yes and no. */
  also: string | null;
  no: string;
  /** It follows at once from what the person did, for which Enter says yes. */
  enter?: boolean;
  /** The share of what is under way that is done, from 0 to 1. */
  progress: number | null;
};

type Told = { seq: number; questions: (AppQuestion & { views: string[] })[] };

type AppSide = {
  view: string;
  listen: (hear: (told: Told) => void) => void;
  read: () => Promise<Told>;
  /** Tells the app that this view shows what was open at `seq`. */
  shown: (seq: number) => void;
};

const withoutProgress = (question: AppQuestion): string =>
  JSON.stringify({ ...question, progress: undefined });

/** Keeps the one question this view shows: the last one asked here. */
export const followQuestions = ({ view, listen, read, shown }: AppSide) => {
  let seq = -1;
  let question: AppQuestion | undefined;
  /** The state this view has shown, and is to say so. */
  let toSay: number | undefined;
  const listeners = new Set<() => void>();

  const take = (told: Told) => {
    // What was read may be older than what was heard meanwhile.
    if (told.seq < seq) return;
    seq = told.seq;
    const here = told.questions.filter((one) => one.views.includes(view));
    const next: AppQuestion | undefined = here[here.length - 1];
    const before = question;
    question = next;
    // How far a download is needs no answer; anything else does, also the
    // same again: someone asked for it again.
    const onlyFurther =
      !!next &&
      !!before &&
      next.progress !== before.progress &&
      withoutProgress(next) === withoutProgress(before);
    if (next && !onlyFurther) toSay = seq;
    if (JSON.stringify(next) !== JSON.stringify(before) || toSay !== undefined) {
      listeners.forEach((listener) => listener());
    }
  };
  const load = () => {
    read().then(take, () => undefined);
  };

  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    listen(take);
    load();
  };
  return {
    subscribe: (listener: () => void) => {
      start();
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    question: () => question,
    /** Counts up with everything that is to be shown (`onScreen`). */
    toShow: () => toSay ?? 0,
    /** Called once what `question` says is on the screen. */
    onScreen: () => {
      if (toSay === undefined) return;
      shown(toSay);
      toSay = undefined;
    },
    /** The app started again, or this view missed something: read anew. */
    missed: () => {
      seq = -1;
      load();
    },
    /** The app ended, and what it asked with it; the one that runs now may ask anew. */
    restarted: () => {
      seq = -1;
      question = undefined;
      toSay = undefined;
      listeners.forEach((listener) => listener());
      load();
    },
  };
};

const followed = followQuestions({
  view: viewName(),
  listen: (hear) => {
    appListen<Told>('questions-changed', hear).catch(() => undefined);
  },
  read: () => appCommand<Told>('questions'),
  shown: (seq) => {
    appCommand('question_shown', { view: viewName(), seq }).catch(() => undefined);
  },
});
onAppEventsMissed(followed.missed);

const none = () => () => undefined;

/** The question open in this view, if there is one. */
export const useAppQuestion = (): AppQuestion | undefined =>
  useSyncExternalStore(appAnswers() ? followed.subscribe : none, followed.question);

/** Changes whenever the app waits to hear that this view shows its question. */
export const useToShow = (): number =>
  useSyncExternalStore(appAnswers() ? followed.subscribe : none, followed.toShow);

export const questionOnScreen = followed.onScreen;

/** This tab goes on with a desktop app that was started again. */
export const askedAnew = followed.restarted;

/** Answers a question as it stands in this view. */
export const answerQuestion = (
  { id, rev }: AppQuestion,
  yes: boolean,
  also = false
): Promise<boolean> =>
  appCommand<boolean>('question_answer', { id, rev, yes, ...(also && { also }) });
