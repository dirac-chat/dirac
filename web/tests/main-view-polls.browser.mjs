// Voting in a poll and ending it when what is asked for cannot be sent, in
// the whole app on the mock backend: the notice says why, the choice stays on
// the poll as one that does not count yet, and it can be sent again.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { apart, placeOf, pressTwice } from './support/pressTwice.mjs';

const HARBOR = '!harbor:example.org';
const BRAM = '@bram:example.org';
const ME = '@robin:example.org';
const at = `/home/${HARBOR}`;
const TIDES = 'High tide is at noon';
const REASON = 'The homeserver cannot be reached.';
const UNCOUNTED = ': Your vote is not counted yet';

/** A poll where Bram has chosen the soup. */
const poll = (fields = {}) => ({
  id: '$lunch',
  sender: ME,
  body: {
    t: 'poll',
    eventType: 'org.matrix.msc3381.poll.start',
    content: {},
    poll: {
      question: 'Lunch at the pier?',
      kind: 'disclosed',
      maxSelections: 1,
      answers: [
        { id: 'soup', text: 'Soup' },
        { id: 'salad', text: 'Salad' },
        { id: 'bread', text: 'Bread' },
      ],
      votes: [{ answerId: 'soup', count: 1, voters: [BRAM] }],
      voterCount: 1,
      ownAnswers: [],
      unreadable: 0,
      incomplete: false,
      editable: false,
      hasBeenEdited: false,
      ...fields,
    },
  },
});

/** The answers that are chosen, each with what is said of it. */
const chosen = (view, role = 'radio') =>
  view.timeline.getByRole(role, { checked: true }).evaluateAll((all) =>
    all.map((one) => {
      const about = document.getElementById(one.getAttribute('aria-describedby') ?? '');
      return [one.innerText.replace(/[\s✓]+/g, ''), about?.innerText].filter(Boolean).join(': ');
    })
  );

/** The answers of every vote the app has tried to send. */
const votes = async (view) =>
  (await view.asked('timeline.send')).map(
    ({ content }) => content['org.matrix.msc3381.poll.response']?.answers
  );

await mainViewSuite((check) => {
  check('a vote that is not sent stays chosen and is sent again', { at }, async (view) => {
    const { page, timeline } = view;
    await view.hear(TIDES);
    await view.world('push', HARBOR, poll());
    const answer = (name) => timeline.getByRole('radio', { name });
    await answer('Salad').waitFor();
    await view.world('refuse', 'timeline.send', REASON);
    await answer('Salad').focus();
    await page.keyboard.press('Space');
    await view.saidOnce(`Your vote was not sent: ${REASON}`);

    // The choice stands, and does not count: the result is as it was.
    assert.deepEqual(await chosen(view), [`Salad${UNCOUNTED}`]);
    const shown = timeline.getByTestId('poll');
    assert.match(await shown.innerText(), /1 \(100%\)[\s\S]*0 \(0%\)[\s\S]*1 vote/);
    assert.equal(await answer('Salad').evaluate((one) => one === document.activeElement), true);

    // Pressed again it is tried again, and so by the button beside the words.
    await apart(page);
    await page.keyboard.press('Space');
    await eventually(() => votes(view), [['salad'], ['salad']]);
    await eventually(() => chosen(view), [`Salad${UNCOUNTED}`]);
    await view.world('allow', 'timeline.send');
    await timeline.getByRole('button', { name: 'Retry', exact: true }).click();
    await eventually(() => chosen(view), ['Salad']);
    await eventually(() => votes(view), [['salad'], ['salad'], ['salad']]);
    await shown.getByText('2 votes', { exact: true }).waitFor();
    assert.equal(await timeline.getByText('not counted yet').count(), 0);
  });

  check('a changed vote that is not sent can be taken back', { at }, async (view) => {
    const { page, timeline } = view;
    await view.world(
      'push',
      HARBOR,
      poll({
        votes: [{ answerId: 'soup', count: 2, voters: [BRAM, ME] }],
        voterCount: 2,
        ownAnswers: ['soup'],
      })
    );
    const answer = (name) => timeline.getByRole('radio', { name });
    await answer('Bread').waitFor();
    await view.world('refuse', 'timeline.send', REASON);
    await answer('Bread').click();
    await eventually(() => chosen(view), ['Bread: Your changed vote is not counted yet']);
    // Until the notice of it has gone: it would come back with the room, a
    // moment later, and push the answers up from under the press below.
    const notice = page.getByRole('button', { name: 'Dismiss' });
    await notice.waitFor();
    await notice.waitFor({ state: 'hidden' });

    // Another room and back: the choice is still there.
    await view.openRoom('Attic');
    await view.sees(view.message('Boxes are upstairs'));
    await view.openRoom('Harbor Plans');
    await eventually(() => chosen(view), ['Bread: Your changed vote is not counted yet']);

    // The vote that counts is chosen again: nothing has to be sent.
    await answer('Soup').click();
    await eventually(() => chosen(view), ['Soup']);
    assert.deepEqual(await votes(view), [['bread']]);
  });

  check('several answers that are not sent are changed before they are', { at }, async (view) => {
    const { timeline, page } = view;
    const picked = () => chosen(view, 'checkbox');
    await view.world('push', HARBOR, poll({ maxSelections: 2 }));
    const answer = (name) => timeline.getByRole('checkbox', { name });
    await answer('Salad').waitFor();
    await view.world('refuse', 'timeline.send', REASON);
    await answer('Salad').click();
    await eventually(picked, [`Salad${UNCOUNTED}`]);
    await answer('Bread').click();
    await eventually(picked, [`Salad${UNCOUNTED}`, `Bread${UNCOUNTED}`]);
    await view.world('allow', 'timeline.send');
    await answer('Salad').click();
    await eventually(picked, ['Bread']);
    assert.deepEqual(await votes(view), [['salad'], ['salad', 'bread'], ['bread']]);

    // Ended by its maker elsewhere, a poll shows only what counted.
    await view.world('refuse', 'timeline.send', REASON);
    await apart(page);
    await answer('Salad').click();
    await eventually(async () => (await picked()).length, 2);
    const [{ body }] = (await view.world('eventsOf', HARBOR)).slice(-1);
    await view.world('patch', HARBOR, '$lunch', {
      body: { ...body, poll: { ...body.poll, endTs: 1 } },
    });
    await timeline.getByText('Poll ended').waitFor();
    assert.equal(await timeline.getByText('not counted yet').count(), 0);
  });

  check('a poll that is not ended says why, and is asked again', { at }, async (view) => {
    const { timeline, over } = view;
    await view.hear(TIDES);
    await view.world('push', HARBOR, poll());
    await timeline.getByRole('button', { name: 'End poll', exact: true }).click();
    await view.world('refuse', 'timeline.send', REASON);
    await view.choose('End poll');
    await view.saidOnce(`The poll was not ended: ${REASON}`);
    assert.equal(await over.getByText('End poll?').count(), 1, 'the question stays');
    await view.world('allow', 'timeline.send');
    await view.choose('End poll');
    await over.getByText('End poll?').waitFor({ state: 'detached' });
    await timeline.getByText('Poll ended').waitFor();
  });

  check('a double press votes once, and ends no poll by itself', { at }, async (view) => {
    const { timeline, over, page } = view;
    await view.world('push', HARBOR, poll({ maxSelections: 2 }));
    await pressTwice(page, timeline.getByRole('checkbox', { name: 'Salad' }));
    assert.deepEqual(await votes(view), [['salad']], 'and the vote is not taken back');
    await eventually(async () => (await chosen(view, 'checkbox')).length, 1);
    // A press that is meant takes it back.
    await apart(page);
    await timeline.getByRole('checkbox', { name: 'Salad' }).click();
    await eventually(async () => (await votes(view)).length, 2);

    const end = timeline.getByRole('button', { name: 'End poll', exact: true });
    const sure = over.getByRole('button', { name: 'End poll', exact: true });
    await end.click();
    const answer = await placeOf(sure);
    await page.keyboard.press('Escape');
    await sure.waitFor({ state: 'detached' });
    await pressTwice(page, end, {
      under: ['End poll?', answer],
      still: ['*', 'End poll?'],
    });
    assert.equal(await timeline.getByText('Poll ended').count(), 0);
    await sure.click();
    await timeline.getByText('Poll ended').waitFor();
  });
});
