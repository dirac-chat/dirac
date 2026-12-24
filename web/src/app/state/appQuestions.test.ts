import test from 'node:test';
import assert from 'node:assert/strict';
import { AppQuestion, followQuestions } from './appQuestions';

const QUESTION: AppQuestion = {
  id: 3,
  rev: 3,
  answered: false,
  kind: 'plain',
  title: 'Dirac 2.1.0 is available',
  text: null,
  notes: null,
  yes: 'Install',
  also: null,
  no: 'Later',
  progress: null,
};
type Told = { seq: number; questions: (AppQuestion & { views: string[] })[] };

const follow = (first: Told = { seq: 0, questions: [] }) => {
  let hear: (told: Told) => void = () => undefined;
  let kept = first;
  const shown: number[] = [];
  const followed = followQuestions({
    view: 'one',
    listen: (listener) => {
      hear = listener;
    },
    read: async () => kept,
    shown: (seq) => shown.push(seq),
  });
  let changes = 0;
  followed.subscribe(() => {
    changes += 1;
  });
  return {
    followed,
    shown,
    changes: () => changes,
    tell: (seq: number, ...questions: Told['questions']) => hear({ seq, questions }),
    keep: (told: Told) => {
      kept = told;
    },
  };
};
const settle = () =>
  new Promise((resolve) => {
    setTimeout(resolve);
  });

test('a view shows what was asked there last, and says so once', () => {
  const { followed, shown, tell } = follow();
  tell(4, { ...QUESTION, views: ['one'] });
  assert.equal(followed.question()?.id, 3);
  assert.equal(followed.toShow(), 4);
  followed.onScreen();
  followed.onScreen();
  assert.deepEqual(shown, [4]);
  tell(
    6,
    { ...QUESTION, views: ['one'] },
    { ...QUESTION, id: 5, rev: 5, views: ['one', 'window'] }
  );
  assert.equal(followed.question()?.id, 5);
  tell(7, { ...QUESTION, id: 5, rev: 5, views: ['window'] });
  assert.equal(followed.question(), undefined);
});

test('how far a download is needs no word, the same question again does', () => {
  const { followed, shown, tell } = follow();
  const busy = { ...QUESTION, kind: 'busy' as const, progress: 0.1, views: ['one'] };
  tell(4, busy);
  followed.onScreen();
  tell(5, { ...busy, progress: 0.2 });
  followed.onScreen();
  assert.equal(followed.question()?.progress, 0.2);
  assert.deepEqual(shown, [4]);
  // Asked for there again.
  tell(6, { ...busy, progress: 0.2 });
  followed.onScreen();
  assert.deepEqual(shown, [4, 6]);
});

test('what is read late does not take back what was heard', async () => {
  const { followed, tell } = follow({ seq: 2, questions: [] });
  tell(4, { ...QUESTION, views: ['one'] });
  await settle();
  assert.equal(followed.question()?.id, 3);
});

test('an app that started again counts anew', async () => {
  const { followed, tell, keep } = follow();
  tell(40, { ...QUESTION, views: ['one'] });
  keep({ seq: 0, questions: [] });
  followed.missed();
  await settle();
  assert.equal(followed.question(), undefined);
  tell(2, { ...QUESTION, id: 1, rev: 1, views: ['one'] });
  assert.equal(followed.question()?.id, 1);
});

test('what an app asked is over when another runs', async () => {
  const { followed, tell, keep, shown } = follow();
  tell(9, { ...QUESTION, kind: 'busy', views: ['one'] });
  keep({ seq: 0, questions: [] });
  followed.restarted();
  assert.equal(followed.question(), undefined);
  await settle();
  assert.equal(followed.question(), undefined);
  // The new app counts from the start.
  tell(1, { ...QUESTION, views: ['one'] });
  assert.equal(followed.question()?.id, 3);
  followed.onScreen();
  assert.deepEqual(shown, [1]);
});
