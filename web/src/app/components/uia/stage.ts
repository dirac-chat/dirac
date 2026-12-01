import type { UiaAsk } from '../../../backend/protocol.gen';

/** The stage the user goes through next, and how. */
export type ChosenStage = {
  stage: string;
  /**
   * The homeserver's own page for the stage, when the app cannot do it
   * itself: single sign-on, and any stage it has no form for.
   */
  fallback?: string;
  /** Which stage of its flow this is, from 1, and how many the flow has. */
  step: number;
  steps: number;
};

const DUMMY = 'm.login.dummy';

/**
 * The flows of exactly the stages the user picked, such as on a form that
 * asked for a registration token or an email address, with room for a
 * dummy stage; the shortest first.
 */
export const flowsForStages = (flows: string[][], picked: string[]): string[][] =>
  flows
    .filter(
      (flow) =>
        (flow.length === picked.length ||
          (flow.length === picked.length + 1 && !picked.includes(DUMMY) && flow.includes(DUMMY))) &&
        picked.every((stage) => flow.includes(stage))
    )
    .sort((a, b) => a.length - b.length);

/**
 * Picks the next stage of the homeserver's questions: from the first flow
 * whose remaining stages the app can all do itself, else from the first it
 * can get through with the homeserver's pages. With `picked`, the flows of
 * those stages come first. Undefined when no flow can be completed here.
 */
export const chooseStage = (
  ask: UiaAsk,
  native: ReadonlySet<string>,
  picked?: string[]
): ChosenStage | undefined => {
  const preferred = picked ? flowsForStages(ask.flows, picked) : [];
  const flows = [...preferred, ...ask.flows.filter((flow) => !preferred.includes(flow))]
    // A flow the completed stages are not all part of is not the one under way.
    .filter((flow) => ask.completed.every((done) => flow.includes(done)))
    .filter((flow) => flow.some((stage) => !ask.completed.includes(stage)));
  const left = (flow: string[]) => flow.filter((stage) => !ask.completed.includes(stage));
  const doable = (stage: string) => native.has(stage) || stage in ask.fallback;
  const flow =
    flows.find((candidate) => left(candidate).every((stage) => native.has(stage))) ??
    flows.find((candidate) => left(candidate).every(doable));
  if (!flow) return undefined;
  const [stage] = left(flow);
  const position = { step: flow.length - left(flow).length + 1, steps: flow.length };
  return native.has(stage)
    ? { stage, ...position }
    : { stage, fallback: ask.fallback[stage], ...position };
};
