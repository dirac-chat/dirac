import type { UiaAsk } from '../../../backend/protocol.gen';

/** The stage the user goes through next, and how. */
export type ChosenStage = {
  stage: string;
  /**
   * The homeserver's own page for the stage, when the app cannot do it
   * itself: single sign-on, and any stage it has no form for.
   */
  fallback?: string;
};

/**
 * Picks the next stage of the homeserver's questions: from the first flow
 * whose remaining stages the app can all do itself, else from the first it
 * can get through with the homeserver's pages. Undefined when no flow can
 * be completed here.
 */
export const chooseStage = (ask: UiaAsk, native: ReadonlySet<string>): ChosenStage | undefined => {
  const remaining = ask.flows
    // A flow the completed stages are not all part of is not the one under way.
    .filter((flow) => ask.completed.every((done) => flow.includes(done)))
    .map((flow) => flow.filter((stage) => !ask.completed.includes(stage)))
    .filter((stages) => stages.length > 0);
  const doable = (stage: string) => native.has(stage) || stage in ask.fallback;
  const flow =
    remaining.find((stages) => stages.every((stage) => native.has(stage))) ??
    remaining.find((stages) => stages.every(doable));
  if (!flow) return undefined;
  const [stage] = flow;
  return native.has(stage) ? { stage } : { stage, fallback: ask.fallback[stage] };
};
