// Whether the page of a call said at the right times that it is still connecting.

const STILL = 'Still connecting to the call…';
/** When it says so: that long after the press, or after the connection if that is there by then. */
const AFTER = 5_000;

/**
 * What was wrong with what the page `said`, each with when, in ms from the press: `connected` is when
 * the connection was there, `way` when something got out for the first time. `slow` is how much later
 * a busy machine may be.
 *
 * @param {{ said: [number, string][], connected: number, way: number, slow?: number }} given
 */
export const wrongOfConnecting = ({ said, connected, way, slow = 1 }) => {
  const due = connected > AFTER ? AFTER : connected + AFTER;
  const late = 1_000 * slow;
  const wrong = [];
  if (!(connected >= 0) || !(way >= 0)) return ['it is not known when there was a way'];
  const [came, went, ...more] = said;
  // Between the two it may say so or not.
  if (!came) return way > due + late ? ['it said nothing'] : [];
  if (said.some(([, words]) => words !== STILL && words !== ''))
    wrong.push('it said something else');
  if (came[1] !== STILL || came[0] < due - 500) wrong.push('it said so too early');
  if (came[0] > due + late) wrong.push('it said so late');
  if (!went) wrong.push('it still says so');
  else if (went[0] < way - 200) wrong.push('it went before there was a way');
  else if (went[0] > way + late) wrong.push('it stayed when there was a way');
  if (more.length > 0) wrong.push('it came again');
  return wrong;
};
