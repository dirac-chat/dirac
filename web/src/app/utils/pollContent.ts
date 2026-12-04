/**
 * Polls in both of the forms MSC3381 gives them: the unstable one most
 * clients send (`org.matrix.msc3381.poll.*`), and the stable one
 * (`m.poll.*`), whose texts are arrays of representations.
 */

const UNSTABLE_START = 'org.matrix.msc3381.poll.start';
const STABLE_START = 'm.poll.start';
const UNSTABLE_TEXT = 'org.matrix.msc1767.text';
const STABLE_TEXT = 'm.text';

const nonEmpty = (text: unknown): string | undefined =>
  typeof text === 'string' && text.trim().length > 0 ? text : undefined;

/**
 * The plain text of an extensible text: a string, or the stable form's
 * array of representations, of which the plain one is taken (one without a
 * type is plain).
 */
export const extensibleText = (value: unknown): string | undefined => {
  if (!Array.isArray(value)) return nonEmpty(value);
  const reps = value.filter(
    (rep): rep is { body: unknown; mimetype?: unknown } =>
      !!rep && typeof rep === 'object' && 'body' in rep
  );
  const plain = reps.find((rep) => rep.mimetype === undefined || rep.mimetype === 'text/plain');
  return nonEmpty(plain?.body) ?? nonEmpty(reps[0]?.body);
};

/** The text an event or block shows: its extensible text, or its `body`. */
export const textOf = (content: Record<string, unknown>): string | undefined =>
  extensibleText(content[STABLE_TEXT]) ??
  extensibleText(content[UNSTABLE_TEXT]) ??
  nonEmpty(content.body);

export type PollStartData = {
  question: string;
  answers: { id: string; text: string }[];
  maxSelections: number;
  undisclosed: boolean;
  /** Sent in the stable form: a change of it goes in that form too. */
  stable: boolean;
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** What a poll's start asks, in either form; `undefined` for anything else. */
export const readPollStart = (content: Record<string, unknown>): PollStartData | undefined => {
  const unstable = asRecord(content[UNSTABLE_START]);
  const stable = unstable
    ? undefined
    : asRecord(content['m.poll']) ?? asRecord(content[STABLE_START]);
  const block = unstable ?? stable;
  if (!block) return undefined;
  const question = asRecord(block.question);
  const answers = Array.isArray(block.answers) ? block.answers : [];
  const kind = typeof block.kind === 'string' ? block.kind : '';
  const max = typeof block.max_selections === 'number' ? block.max_selections : 1;
  return {
    question: (question && textOf(question)) ?? '',
    answers: answers.flatMap((answer) => {
      const record = asRecord(answer);
      const id = record?.['m.id'] ?? record?.id;
      return record && typeof id === 'string' ? [{ id, text: textOf(record) ?? '' }] : [];
    }),
    maxSelections: Math.max(1, max),
    // Only a poll that says it discloses its votes does (MSC3381).
    undisclosed: kind !== 'm.disclosed' && kind !== 'org.matrix.msc3381.poll.disclosed',
    stable: !unstable,
  };
};

/** The event that starts a poll, in the form asked for. */
export const pollStartEvent = (
  poll: Omit<PollStartData, 'stable'>,
  fallback: string,
  stable: boolean
): { eventType: string; content: Record<string, unknown> } => {
  if (stable) {
    const text = (body: string) => [{ body }];
    return {
      eventType: STABLE_START,
      content: {
        'm.poll': {
          question: { [STABLE_TEXT]: text(poll.question) },
          kind: poll.undisclosed ? 'm.undisclosed' : 'm.disclosed',
          max_selections: poll.maxSelections,
          answers: poll.answers.map(({ id, text: answer }) => ({
            'm.id': id,
            [STABLE_TEXT]: text(answer),
          })),
        },
        [STABLE_TEXT]: text(fallback),
      },
    };
  }
  return {
    eventType: UNSTABLE_START,
    content: {
      [UNSTABLE_START]: {
        question: { [UNSTABLE_TEXT]: poll.question, body: poll.question, msgtype: 'm.text' },
        kind: poll.undisclosed
          ? 'org.matrix.msc3381.poll.undisclosed'
          : 'org.matrix.msc3381.poll.disclosed',
        max_selections: poll.maxSelections,
        answers: poll.answers.map(({ id, text }) => ({ id, [UNSTABLE_TEXT]: text })),
      },
      [UNSTABLE_TEXT]: fallback,
      body: fallback,
      msgtype: 'm.text',
    },
  };
};

/** A change of a poll that was sent, in the form the poll was sent in. */
export const pollEditEvent = (
  pollEventId: string,
  poll: Omit<PollStartData, 'stable'>,
  fallback: string,
  stable: boolean
): { eventType: string; content: Record<string, unknown> } => {
  const { eventType, content } = pollStartEvent(poll, fallback, stable);
  return {
    eventType,
    content: {
      ...content,
      'm.new_content': content,
      'm.relates_to': { rel_type: 'm.replace', event_id: pollEventId },
    },
  };
};
