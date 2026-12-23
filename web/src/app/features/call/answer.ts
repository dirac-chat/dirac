/** What decides whether a ring can be answered here. */
export type AnswerFacts = {
  callsDisabled: boolean;
  webrtcMissing: boolean;
  /** Whether the room's power levels are known yet. */
  permissionsKnown: boolean;
  /** Whether the account may write its call membership in the room. */
  canCall: boolean;
  inOtherCall: boolean;
};

/**
 * Whether the answer buttons are off, and the reason shown for it. While the
 * room's permissions are still unknown they are off without a reason: an
 * answer then could only fail.
 */
export const answerBlocked = (facts: AnswerFacts): { blocked: boolean; reason?: string } => {
  if (facts.callsDisabled) {
    return { blocked: true, reason: 'Calls are turned off in Settings, under Desktop App.' };
  }
  if (facts.webrtcMissing) {
    return { blocked: true, reason: "This system's web engine cannot make calls." };
  }
  if (!facts.permissionsKnown) return { blocked: true };
  if (!facts.canCall) {
    return { blocked: true, reason: "You don't have permission to join calls here." };
  }
  if (facts.inOtherCall) return { blocked: true, reason: 'End the current call to answer.' };
  return { blocked: false };
};
