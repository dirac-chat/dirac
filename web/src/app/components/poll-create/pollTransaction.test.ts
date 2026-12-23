import test from 'node:test';
import assert from 'node:assert/strict';

import { pollStartEvent } from '../../utils/pollContent';
import { pollTransactions } from './pollTransaction';

const poll = (question: string) =>
  pollStartEvent(
    {
      question,
      answers: [
        { id: 'a', text: 'Yes' },
        { id: 'b', text: 'No' },
      ],
      maxSelections: 1,
      undisclosed: false,
    },
    question,
    false
  );

test('a poll sent again as it was keeps its transaction ID, a changed one gets another', () => {
  let made = 0;
  const transactionOf = pollTransactions(() => {
    made += 1;
    return `txn-${made}`;
  });
  assert.equal(transactionOf(poll('Lunch?')), 'txn-1');
  assert.equal(transactionOf(poll('Lunch?')), 'txn-1');
  assert.equal(transactionOf(poll('Dinner?')), 'txn-2');
});
