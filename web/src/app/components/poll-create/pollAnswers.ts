/** An answer as the dialog sends it, and the answer of the poll it was, if any. */
export type DraftAnswer = {
  text: string;
  /** The id of the answer of the poll this one started as. */
  answerId?: string;
  /** That answer's text. */
  originalText?: string;
};

/**
 * The ids of the answers to send, in their order. A new poll numbers its
 * answers. A changed poll keeps the id of each answer whose text is
 * unchanged, wherever it moved, so that a vote for it stays with it; an
 * answer that is new or reworded gets an id that no answer of the poll had,
 * so that no vote moves to it.
 */
export const pollAnswerIds = (
  drafts: ReadonlyArray<DraftAnswer>,
  previousIds: ReadonlyArray<string> = []
): string[] => {
  const used = new Set<string>();
  const kept = drafts.map((draft) => {
    const { answerId, originalText } = draft;
    if (answerId === undefined || originalText === undefined) return undefined;
    if (originalText.trim() !== draft.text.trim() || used.has(answerId)) return undefined;
    used.add(answerId);
    return answerId;
  });
  const taken = new Set(previousIds);
  let counter = 0;
  const fresh = (): string => {
    let id: string;
    do {
      counter += 1;
      id = `${counter}`;
    } while (taken.has(id) || used.has(id));
    used.add(id);
    return id;
  };
  return kept.map((id) => id ?? fresh());
};
