// The languages by name. One may hold another (a page holds scripts and
// styles, Markdown holds anything), so they find each other here.

import type { Step } from './scanner';

export type Language = {
  /** As shown to people. */
  title: string;
  /** Makes the first step; asked for once, when the language is first used. */
  make: () => Step;
  state?: () => unknown;
};

const languages = new Map<string, Language>();
const steps = new Map<Language, Step>();

/** Adds a language under its names, given as `Title: name name`. */
export const define = (titleAndNames: string, make: () => Step, state?: () => unknown): void => {
  const [title, names] = titleAndNames.split(': ');
  const language = { title, make, state };
  names.split(' ').forEach((name) => languages.set(name, language));
};

/** The language of a name as people write it after the three backticks. */
export const findLanguage = (name: string): Language | undefined => {
  const plain = name.trim().toLowerCase();
  return languages.get(plain) ?? languages.get(plain.replace(/[\s_-]/g, ''));
};

export const languageNames = (): string[] => [...languages.keys()];

export const startOf = (language: Language): { step: Step; state: unknown } => {
  let step = steps.get(language);
  if (!step) {
    step = language.make();
    steps.set(language, step);
  }
  return { step, state: language.state?.() };
};
